/**
 * AH-08 / R07.1 hardening of the export worker. Real HTTP against real Postgres.
 * - The private-storage rule holds at the writer the worker uses, not only at
 *   the request.
 * - A leftover uncommitted file never blocks the retry of the same export.
 * - An erased requester cannot queue work; an erasure that competes with a
 *   running build completes, leaving no row, no archive and no output.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "fs/promises";
// The shared fs.promises object the export files module calls, so a stub reaches it.
import fsShared from "fs/promises";
import * as os from "os";
import * as path from "path";
import { eq } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { listPersonalExportFiles, personalExportRoot, removePersonalExportFile } from "../settings.privacy-export.files";
import { checkPersonalExportStorageAtBoot, personalExportStorageProblem } from "../settings.privacy-export.storage";
import { drainPersonalExportQueue, setPersonalExportAutoStart } from "../settings.privacy-export.jobs";
import { requestPersonalExport } from "../settings.privacy-export.service";

const password = "SyntheticExportHardening123!";
const originalDir = process.env.PERSONAL_EXPORT_DIR;
const LOCK_WAIT_TIMEOUT_MS = 15_000;
const userIds: string[] = [];
const householdIds: string[] = [];
let app: Awaited<ReturnType<typeof getTestApp>>;
let scratch: string;
type Actor = { id: string; email: string; cookie: string; householdId: string };

async function actor(): Promise<Actor> {
  const id = randomUUID();
  const householdId = randomUUID();
  const email = `export-hardening-${id}@example.invalid`;
  await db.insert(households).values({ id: householdId, name: "Synthetic export hardening", currency: "ZMW" });
  await db.insert(users).values({
    id, email, username: `export-hardening-${id}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: id, householdId, role: "owner" });
  userIds.push(id);
  householdIds.push(householdId);
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  return { id, email, householdId, cookie: (login.headers["set-cookie"] as unknown as string[]).join("; ") };
}

async function enqueue(who: Actor): Promise<string> {
  await request(app).post("/api/settings/security/step-up").set("Cookie", who.cookie).send({ password }).expect(200);
  const response = await request(app).post("/api/settings/privacy/export").set("Cookie", who.cookie).send({}).expect(202);
  return response.body.data.id;
}

const readRow = async (id: string) => (await db.select().from(dataExports).where(eq(dataExports.id, id)))[0];

/**
 * Wait until `count` sessions are blocked, directly or through a queue of waiters, by this
 * fixture's own lock holder (not by anything else in the database).
 */
async function waitForSessionsBlockedBy(blockerPid: number, count: number): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(`
      WITH RECURSIVE blocked AS (
        SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid)))
      SELECT count(*)::int AS waiting FROM blocked`, [blockerPid]);
    if (rows[0].waiting >= count) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`fewer than ${count} sessions were ever blocked by the fixture's lock holder`);
}

describe("AH-08 export worker hardening", () => {
  beforeAll(async () => {
    setPersonalExportAutoStart(false);
    app = await getTestApp();
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-export-hardening-"));
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  }, 60000);

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  });

  afterAll(async () => {
    // Every drain a test needs is awaited inside that test and auto-start is off, so nothing is running here.
    // The owned scratch directory holds every file this suite wrote; it is removed whole, and the ambient
    // PERSONAL_EXPORT_DIR is restored last so no cleanup step resolves the original root.
    try {
      for (const id of userIds) await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [id]);
      for (const id of userIds) await db.delete(auditLogs).where(eq(auditLogs.userId, id));
      for (const id of userIds) await db.delete(dataExports).where(eq(dataExports.userId, id));
      for (const id of householdIds) await db.delete(householdMembers).where(eq(householdMembers.householdId, id));
      for (const id of householdIds) await db.delete(households).where(eq(households.id, id));
      for (const id of userIds) await db.delete(users).where(eq(users.id, id));
      if (scratch) await fs.rm(scratch, { recursive: true, force: true });
    } finally {
      if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
      else process.env.PERSONAL_EXPORT_DIR = originalDir;
    }
  });

  it("refuses at the worker to write inside uploads/, which /uploads/* serves, and fails the export", async () => {
    const who = await actor();
    const id = await enqueue(who);
    const insideUploads = path.join(process.cwd(), "uploads", `personal-exports-${randomUUID()}`);
    process.env.PERSONAL_EXPORT_DIR = insideUploads;
    try {
      await drainPersonalExportQueue();
      expect(await readRow(id)).toMatchObject({ status: "failed", parameters: expect.objectContaining({ failure: "storage_unavailable" }) });
      await expect(fs.stat(insideUploads)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
      await fs.rm(insideUploads, { recursive: true, force: true });
    }
  });

  it("builds an export although an earlier uncommitted attempt left bytes at its path", async () => {
    const who = await actor();
    const id = await enqueue(who);
    await fs.mkdir(personalExportRoot(), { recursive: true });
    await fs.writeFile(path.join(personalExportRoot(), `${id}.zip`), "leftover from an attempt that never committed");
    await drainPersonalExportQueue();
    const row = await readRow(id);
    expect(row.status).toBe("ready");
    const bytes = await fs.readFile(path.join(personalExportRoot(), `${id}.zip`));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe((row.parameters as { sha256: string }).sha256);
  });

  it("refuses to queue an export for an account that has been erased", async () => {
    const who = await actor();
    await request(app).post("/api/settings/security/step-up").set("Cookie", who.cookie).send({ password }).expect(200);
    await request(app).post("/api/settings/account/delete").set("Cookie", who.cookie).send({ password }).expect(200);
    await expect(requestPersonalExport({ userId: who.id, householdId: who.householdId })).rejects.toThrow();
    expect(await db.select().from(dataExports).where(eq(dataExports.userId, who.id))).toHaveLength(0);
  });

  it("lets an erasure that competes with a running build finish, with no row, archive or output left", async () => {
    const who = await actor();
    const id = await enqueue(who);
    await request(app).post("/api/settings/security/step-up").set("Cookie", who.cookie).send({ password }).expect(200);
    const holder = await pool.connect();
    let erasing: Promise<{ status: number }> | undefined;
    let draining: Promise<void> | undefined;
    let isHolding = false;
    try {
      await holder.query("BEGIN");
      isHolding = true;
      const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
      await holder.query("SELECT 1 FROM household_members WHERE user_id = $1 FOR UPDATE", [who.id]);
      // The erasure queues first on the membership lock, then the build behind it.
      erasing = request(app).post("/api/settings/account/delete").set("Cookie", who.cookie).send({ password })
        .then(response => ({ status: response.status }));
      await waitForSessionsBlockedBy(pid, 1);
      draining = drainPersonalExportQueue();
      await waitForSessionsBlockedBy(pid, 2);
      await holder.query("COMMIT");
      isHolding = false;
      const erased = await erasing;
      await draining;
      expect(erased.status).toBe(200);
    } finally {
      if (isHolding) await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      await erasing?.catch(() => undefined);
      await draining?.catch(() => undefined);
    }
    expect(await readRow(id)).toBeUndefined();
    await expect(fs.stat(path.join(personalExportRoot(), `${id}.zip`))).rejects.toMatchObject({ code: "ENOENT" });
    const [row] = await db.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, who.id));
    expect(row.erasedAt).not.toBeNull();
  });

  describe("a root below a regular file, whatever errno the platform reports", () => {
    /** A root whose parent is a regular file, plus a stub that makes realpath report `code` for it, as Linux does for ENOTDIR. */
    async function rootBelowFile(code: string): Promise<void> {
      const file = path.join(scratch, `not-a-directory-${randomUUID()}`);
      await fs.writeFile(file, "synthetic");
      process.env.PERSONAL_EXPORT_DIR = path.join(file, "exports");
      const realRealpath: (target: string) => Promise<string> = fsShared.realpath.bind(fsShared);
      vi.spyOn(fsShared, "realpath").mockImplementation(async target => {
        const asked = String(target);
        if (asked === file || !asked.startsWith(file)) return realRealpath(asked);
        throw Object.assign(new Error(`${code}: stubbed realpath`), { code });
      });
    }

    async function traces(userId: string): Promise<{ rows: number; audits: number }> {
      const rows = await db.select({ id: dataExports.id }).from(dataExports).where(eq(dataExports.userId, userId));
      const audits = await db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.userId, userId));
      return { rows: rows.length, audits: audits.length };
    }

    it.each(["ENOTDIR", "EACCES", "ELOOP", "ENAMETOOLONG"])(
      "answers 503 EXPORT_STORAGE_UNAVAILABLE with no row or audit when realpath reports %s, and the boot check reports it",
      async code => {
        const who = await actor();
        await rootBelowFile(code);
        await request(app).post("/api/settings/security/step-up").set("Cookie", who.cookie).send({ password }).expect(200);
        const before = await traces(who.id);
        const response = await request(app).post("/api/settings/privacy/export").set("Cookie", who.cookie).send({});
        expect(response.status).toBe(503);
        expect(response.body.error.code).toBe("EXPORT_STORAGE_UNAVAILABLE");
        expect(await traces(who.id)).toEqual(before);
        expect(await personalExportStorageProblem()).toEqual(expect.any(String));
        expect(await checkPersonalExportStorageAtBoot()).toBe(false);
      },
    );

    it("reports an errno it has no reading for as the reason, never as a generic 500", async () => {
      const who = await actor();
      await rootBelowFile("EIO");
      await request(app).post("/api/settings/security/step-up").set("Cookie", who.cookie).send({ password }).expect(200);
      const response = await request(app).post("/api/settings/privacy/export").set("Cookie", who.cookie).send({});
      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe("EXPORT_STORAGE_UNAVAILABLE");
      expect(await traces(who.id)).toEqual({ rows: 0, audits: 0 });
      expect(await personalExportStorageProblem()).toContain("EIO");
      expect(await checkPersonalExportStorageAtBoot()).toBe(false);
    });

    it.each(["ERR_INVALID_ARG_TYPE", "E_CUSTOM_PROBE"])(
      "lets a programming error coded %s propagate as a 500, not a storage 503, and writes nothing",
      async code => {
        const who = await actor();
        await rootBelowFile("ENOTDIR");
        vi.mocked(fsShared.realpath).mockImplementation(async () => {
          throw Object.assign(new TypeError("not a filesystem failure"), { code });
        });
        await request(app).post("/api/settings/security/step-up").set("Cookie", who.cookie).send({ password }).expect(200);
        const response = await request(app).post("/api/settings/privacy/export").set("Cookie", who.cookie).send({});
        expect(response.status).toBe(500);
        expect(response.body.error?.code).not.toBe("EXPORT_STORAGE_UNAVAILABLE");
        expect(await traces(who.id)).toEqual({ rows: 0, audits: 0 });
        await expect(personalExportStorageProblem()).rejects.toMatchObject({ code });
        expect(await checkPersonalExportStorageAtBoot()).toBe(false);
      },
    );

    it("lets a failure that is not a filesystem errno propagate instead of hiding it as a storage reason", async () => {
      await rootBelowFile("ENOTDIR");
      const realpath = vi.mocked(fsShared.realpath);
      realpath.mockImplementation(async () => { throw new TypeError("invalid invocation"); });
      await expect(personalExportStorageProblem()).rejects.toThrow(TypeError);
      expect(await checkPersonalExportStorageAtBoot()).toBe(false);
    });

    it("treats a missing-or-not-a-directory root as holding no exports and nothing to remove", async () => {
      const file = path.join(scratch, `not-a-directory-${randomUUID()}`);
      await fs.writeFile(file, "synthetic");
      process.env.PERSONAL_EXPORT_DIR = path.join(file, "exports");
      const notADirectory = Object.assign(new Error("ENOTDIR: stubbed"), { code: "ENOTDIR" });
      vi.spyOn(fsShared, "readdir").mockRejectedValue(notADirectory);
      vi.spyOn(fsShared, "unlink").mockRejectedValue(notADirectory);
      await expect(listPersonalExportFiles()).resolves.toEqual([]);
      await expect(removePersonalExportFile(randomUUID())).resolves.toBeUndefined();
    });
  });
});
