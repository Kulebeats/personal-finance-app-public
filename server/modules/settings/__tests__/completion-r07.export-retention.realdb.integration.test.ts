/**
 * R07.1 / AH-08 (P1-4): personal-export files do not outlive their purpose.
 * The scheduled sweep expires ready exports past the retention window, deletes
 * their files and writes an audit row; it removes export files no ready row
 * owns (after a grace period, so an export being created is never touched);
 * and erasure leaves no export file behind, even when its post-commit removal
 * failed. Real HTTP and real Postgres.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as fs from "fs/promises";
import fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { PERSONAL_EXPORT_TYPE } from "@shared/personal-data-export";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { drainPersonalExportQueue } from "../settings.privacy-export.jobs";
import { SCHEDULED_JOBS } from "../../../core/scheduling/jobRegistry";
import { readPersonalExportFile, writePersonalExportFile, type PersonalExportFileFormat } from "../settings.privacy-export.files";
import { sweepPersonalExports } from "../settings.privacy-export.retention";
import { logger } from "../../../utils/logger";

const DAY_MS = 24 * 60 * 60 * 1000;
const CHILD_RUNNER = fileURLToPath(new URL("./helpers/export-sweep-child.ts", import.meta.url));
/** The protected tsx entry point: installs the network and Postgres guards and verifies the database marker first. */
const PROTECTED_ENTRY = fileURLToPath(new URL("../../../testing/run-script.ts", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const password = "SyntheticExportRetention123!";
const originalDir = process.env.PERSONAL_EXPORT_DIR;
const userIds: string[] = [];
const householdIds: string[] = [];
let app: Awaited<ReturnType<typeof getTestApp>>;
let exportDir: string;
type Actor = { id: string; cookie: string };
let keeper: Actor;
let leaver: Actor;

async function actor(label: string): Promise<Actor> {
  const id = randomUUID();
  const householdId = randomUUID();
  const email = `export-retention-${label}-${id}@example.invalid`;
  await db.insert(households).values({ id: householdId, name: `Synthetic retention ${label}`, currency: "ZMW" });
  await db.insert(users).values({
    id, email, username: `export-retention-${id}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: id, householdId, role: "owner" });
  userIds.push(id);
  householdIds.push(householdId);
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  return { id, cookie: (login.headers["set-cookie"] as unknown as string[]).join("; ") };
}

/** A stored export: its row (created `ageDays` ago) and its file. */
async function storedExport(userId: string, ageDays: number, status = "ready"): Promise<string> {
  const id = randomUUID();
  const bytes = Buffer.from("{\"synthetic\":true}");
  const sections = { profile: 1, memberships: 0, preferences: 0, accounts: 0, transactions: 0, categories: 0, securityEvents: 0 };
  await db.insert(dataExports).values({
    id, userId, householdId: null, exportType: PERSONAL_EXPORT_TYPE, fileFormat: "json", status,
    fileUrl: `/api/settings/privacy/exports/${id}/download`, recordCount: 1,
    parameters: { kind: PERSONAL_EXPORT_TYPE, version: 1, householdId: null,
      sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length, sections },
    createdAt: new Date(Date.now() - ageDays * DAY_MS),
  });
  await writePersonalExportFile(id, bytes);
  await ageFile(id, ageDays);
  return id;
}

async function ageFile(exportId: string, ageDays: number, format: PersonalExportFileFormat = "json"): Promise<void> {
  const when = new Date(Date.now() - ageDays * DAY_MS);
  await fs.utimes(path.join(exportDir, `${exportId}.${format}`), when, when);
}

const FORMATS: readonly PersonalExportFileFormat[] = ["json", "zip"];
const hasFile = (exportId: string, format: PersonalExportFileFormat) =>
  readPersonalExportFile(exportId, format).then(() => true, () => false);
/** A version 1 export is `<id>.json`, a version 2 export (A-27) is `<id>.zip`: either counts. */
const fileExists = async (exportId: string) => (await Promise.all(FORMATS.map(format => hasFile(exportId, format)))).some(Boolean);

async function retentionAudits(exportId: string) {
  return db.select().from(auditLogs).where(and(
    eq(auditLogs.entityType, "data_export"), eq(auditLogs.entityId, exportId), eq(auditLogs.action, "DELETE"),
  ));
}

describe("R07.1 personal-export retention and leftovers", () => {
  beforeAll(async () => {
    exportDir = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-export-retention-"));
    process.env.PERSONAL_EXPORT_DIR = exportDir;
    app = await getTestApp();
    keeper = await actor("keeper");
    leaver = await actor("leaver");
  }, 60000);

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
    else process.env.PERSONAL_EXPORT_DIR = originalDir;
    for (const id of userIds) await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [id]);
    await db.delete(auditLogs).where(inArray(auditLogs.userId, userIds));
    await db.delete(dataExports).where(inArray(dataExports.userId, userIds));
    await db.delete(householdMembers).where(inArray(householdMembers.userId, userIds));
    await db.delete(households).where(inArray(households.id, householdIds));
    await db.delete(users).where(inArray(users.id, userIds));
    await fs.rm(exportDir, { recursive: true, force: true });
  });

  it("runs as a scheduled cleanup job", () => {
    expect(SCHEDULED_JOBS.map((job) => job.name)).toContain("cleanup.personal-exports");
  });

  it("expires a ready export past the window, deletes its file and audits it once; a fresh one stays", async () => {
    const old = await storedExport(keeper.id, 8);
    const fresh = await storedExport(keeper.id, 1);

    const summary = await sweepPersonalExports();
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBe(0);

    const [oldRow] = await db.select().from(dataExports).where(eq(dataExports.id, old));
    expect(oldRow.status).toBe("expired");
    expect(await fileExists(old)).toBe(false);
    const audits = await retentionAudits(old);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ userId: keeper.id, householdId: null });
    expect(audits[0].details).toMatchObject({ exportType: PERSONAL_EXPORT_TYPE, reason: "retention", retentionDays: 7 });

    const [freshRow] = await db.select().from(dataExports).where(eq(dataExports.id, fresh));
    expect(freshRow.status).toBe("ready");
    expect(await fileExists(fresh)).toBe(true);
    expect(await retentionAudits(fresh)).toHaveLength(0);

    // A second run neither re-expires nor re-audits.
    await sweepPersonalExports();
    expect(await retentionAudits(old)).toHaveLength(1);

    const listed = await request(app).get("/api/settings/privacy/exports").set("Cookie", keeper.cookie).expect(200);
    const statuses = Object.fromEntries((listed.body.data as { id: string; status: string }[]).map((item) => [item.id, item.status]));
    expect(statuses).toMatchObject({ [old]: "expired", [fresh]: "ready" });
    await request(app).get(`/api/settings/privacy/exports/${old}/download`).set("Cookie", keeper.cookie).expect(410);
  });

  it("a failed file removal rolls the expiry and its audit back; the next run retires it once", async () => {
    const stuck = await storedExport(keeper.id, 8);
    const realUnlink = fsPromises.unlink.bind(fsPromises);
    const busy = vi.spyOn(fsPromises, "unlink").mockImplementation(async (target) => {
      if (String(target).includes(stuck)) throw Object.assign(new Error("synthetic busy file"), { code: "EBUSY" });
      return realUnlink(target);
    });

    const failedRun = await sweepPersonalExports();
    expect(busy).toHaveBeenCalled();
    expect({ expired: failedRun.expired, failed: failedRun.failed }).toEqual({ expired: 0, failed: 1 });
    const [kept] = await db.select().from(dataExports).where(eq(dataExports.id, stuck));
    expect(kept.status).toBe("ready");
    expect(await fileExists(stuck)).toBe(true);
    expect(await retentionAudits(stuck)).toHaveLength(0);

    busy.mockRestore();
    const retry = await sweepPersonalExports();
    expect({ expired: retry.expired, failed: retry.failed }).toEqual({ expired: 1, failed: 0 });
    const [retired] = await db.select().from(dataExports).where(eq(dataExports.id, stuck));
    expect(retired.status).toBe("expired");
    expect(await fileExists(stuck)).toBe(false);
    expect(await retentionAudits(stuck)).toHaveLength(1);
  });

  it("still expires an export past the window when the queue drain fails", async () => {
    const old = await storedExport(keeper.id, 8);
    // The drain's claim query is the only db.execute on this path; the expiry runs through select/transaction.
    const failing = vi.spyOn(db, "execute").mockRejectedValue(Object.assign(new TypeError("synthetic drain failure"), { code: "ECONNRESET" }));
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const summary = await sweepPersonalExports();

    expect(failing).toHaveBeenCalled();
    // The log line names the error's class and code, and carries neither its message nor an id or path.
    const drainLog = logged.mock.calls.find(([message]) => message === "Personal export sweep could not drain the queue");
    expect(drainLog?.[1]).toEqual({ job: "personal-export-cleanup", errorCode: "ECONNRESET", errorClass: "TypeError" });
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    // The drain failure is counted exactly once and nothing else failed, so the scheduler (which treats
    // failed > 0 as a partial failure) does not mark the period done.
    expect(summary.failed).toBe(1);
    const [row] = await db.select().from(dataExports).where(eq(dataExports.id, old));
    expect(row.status).toBe("expired");
    expect(await fileExists(old)).toBe(false);
    expect(await retentionAudits(old)).toHaveLength(1);
  });

  it("removes an orphan that sits behind more live exports than one batch holds, and keeps the live and the young", async () => {
    // Live exports (ready rows inside the window) with files older than the grace period fill the first batch...
    const live = [await storedExport(keeper.id, 4), await storedExport(keeper.id, 4), await storedExport(keeper.id, 4)];
    // ...the orphan is younger than they are, so an oldest-first scan reaches it only after them...
    const orphan = randomUUID();
    await writePersonalExportFile(orphan, Buffer.from("{}"));
    await ageFile(orphan, 2);
    // ...and a file inside the grace period is never an orphan, however few batches there are.
    const young = randomUUID();
    await writePersonalExportFile(young, Buffer.from("{}"));

    const summary = await sweepPersonalExports({ batchLimit: 2 });

    expect(summary).toMatchObject({ orphansRemoved: 1, failed: 0 });
    expect(await fileExists(orphan)).toBe(false);
    for (const id of live) {
      expect(await fileExists(id)).toBe(true);
      expect((await db.select().from(dataExports).where(eq(dataExports.id, id)))[0].status).toBe("ready");
    }
    expect(await fileExists(young)).toBe(true);
  });

  it("removes an orphan behind ready, queued and running exports whose old staged bytes fill the batch", async () => {
    // Past-grace files owned by a running, a queued and a ready export come first (oldest first) and fill a
    // batch of two; the orphan is younger, so it sits behind all three.
    const owned = [await storedExport(keeper.id, 6, "running"), await storedExport(keeper.id, 5, "queued"), await storedExport(keeper.id, 4)];
    const orphan = randomUUID();
    await writePersonalExportFile(orphan, Buffer.from("{}"));
    await ageFile(orphan, 2);
    const young = randomUUID();
    await writePersonalExportFile(young, Buffer.from("{}"));
    // The drain would build the queued export; reject it so the queued and running rows stay as they are.
    vi.spyOn(db, "execute").mockRejectedValue(new Error("synthetic drain failure"));
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      const summary = await sweepPersonalExports({ batchLimit: 2 });

      expect(summary).toMatchObject({ orphansRemoved: 1, failed: 1 }); // the one failure is the rejected drain
      expect(await fileExists(orphan)).toBe(false);
      for (const id of owned) expect(await fileExists(id)).toBe(true);
      expect(await fileExists(young)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      // Leave no queued row for a later drain to build, and no owned file behind.
      await db.delete(dataExports).where(inArray(dataExports.id, owned.slice(0, 2)));
      await Promise.all(owned.slice(0, 2).map(id => fs.rm(path.join(exportDir, `${id}.json`), { force: true })));
    }
  });

  it("keeps making progress when the oldest removals keep failing: later orphans go within a bounded number of sweeps (one process)", async () => {
    // Three orphans whose removal fails, older than two removable ones; the batch is two attempts a sweep.
    const stuck = [randomUUID(), randomUUID(), randomUUID()];
    const removable = [randomUUID(), randomUUID()];
    const orphans = [...stuck, ...removable];
    for (const [index, id] of orphans.entries()) {
      await writePersonalExportFile(id, Buffer.from("{}"));
      await ageFile(id, 6 - index); // 6, 5, 4, 3, 2 days: stuck are the oldest
    }
    const realUnlink = fsPromises.unlink.bind(fsPromises);
    const blocked = vi.spyOn(fsPromises, "unlink").mockImplementation(async (target) => {
      if (stuck.some(id => String(target).includes(id))) throw Object.assign(new Error("synthetic denied"), { code: "EACCES" });
      return realUnlink(target);
    });
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const remaining = async () => (await Promise.all(orphans.map(async id => [id, await fileExists(id)] as const))).filter(([, there]) => there).map(([id]) => id);
    try {
      // Sweep 1 tries the two oldest and both fail; a fixed oldest-first scan would retry exactly them forever.
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: 0 })).toMatchObject({ orphansRemoved: 0, failed: 2 });
      // Sweep 2 starts two further on: the third stuck file fails, the first removable one goes.
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: 1 })).toMatchObject({ orphansRemoved: 1, failed: 1 });
      // Four files are left, so sweep 3 wraps to the start and fails on the two oldest again; sweep 4 reaches the last removable one.
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: 2 })).toMatchObject({ orphansRemoved: 0, failed: 2 });
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: 3 })).toMatchObject({ orphansRemoved: 1, failed: 1 });
      expect((await remaining()).sort()).toEqual([...stuck].sort());

      // Once the fault clears, the files that kept failing go too, within ceil(3 / 2) more sweeps.
      blocked.mockImplementation(async (target) => realUnlink(target));
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: 4 })).toMatchObject({ orphansRemoved: 2, failed: 0 });
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: 5 })).toMatchObject({ orphansRemoved: 1, failed: 0 });
      expect(await remaining()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await Promise.all(orphans.map(id => fs.rm(path.join(exportDir, `${id}.json`), { force: true })));
    }
  });

  it("rejects a sweep window it cannot place, and accepts a negative rotation", async () => {
    for (const bad of [{ rotation: Number.NaN }, { rotation: 1.5 }, { batchLimit: 0 }, { batchLimit: 2.5 }, { batchLimit: Number.NaN }]) {
      await expect(sweepPersonalExports(bad)).rejects.toBeInstanceOf(RangeError);
    }
    // A negative rotation is a valid integer: the offset still lands inside the list, nothing is skipped or invented.
    const files = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of files.entries()) {
      await writePersonalExportFile(id, Buffer.from("{}"));
      await ageFile(id, 4 - index);
    }
    try {
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: -7 })).toMatchObject({ orphansRemoved: 2, failed: 0 });
      expect(await sweepPersonalExports({ batchLimit: 2, rotation: -8 })).toMatchObject({ orphansRemoved: 1, failed: 0 });
    } finally {
      await Promise.all(files.map(id => fs.rm(path.join(exportDir, `${id}.json`), { force: true })));
    }
  });

  it("reaches later orphans from a fresh process although the oldest removals fail in every process", async () => {
    // Two oldest orphans can never be removed; two removable ones are newer. Queued, running and ready exports
    // hold old files of their own, and a young file may belong to an export being created.
    const stuck = [randomUUID(), randomUUID()];
    const removable = [randomUUID(), randomUUID()];
    const orphans = [...stuck, ...removable];
    for (const [index, id] of orphans.entries()) {
      await writePersonalExportFile(id, Buffer.from("{}"));
      await ageFile(id, 6 - index); // 6, 5, 4, 3 days
    }
    const protectedByStatus = {
      running: await storedExport(keeper.id, 6.5, "running"),
      queued: await storedExport(keeper.id, 5.5, "queued"),
      ready: await storedExport(keeper.id, 4.5),
    };
    const young = randomUUID();
    await writePersonalExportFile(young, Buffer.from("{}"));
    const exists = async (ids: readonly string[]) => (await Promise.all(ids.map(async id => [id, await fileExists(id)] as const))).filter(([, there]) => there).map(([id]) => id).sort();
    const runFreshProcess = (rotation: number) => {
      const result = spawnSync(process.execPath, ["--import", "tsx", PROTECTED_ENTRY, CHILD_RUNNER], {
        cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000,
        env: { ...process.env, STUCK_IDS: stuck.join(","), BATCH_LIMIT: "2", ROTATION: String(rotation) },
      });
      expect(result.status, `${result.stderr}`).toBe(0);
      const line = result.stdout.split("\n").find(entry => entry.startsWith("SWEEP_RESULT "));
      return JSON.parse(String(line).slice("SWEEP_RESULT ".length)) as { pid: number; summary: { orphansRemoved: number; failed: number }; attempted: string[] };
    };
    try {
      // Process one meets the failing oldest batch and exits. Its failures are the two stuck files, plus the forced drain failure.
      const first = runFreshProcess(0);
      expect(first.attempted).toEqual([...stuck].sort());
      expect(first.summary).toMatchObject({ orphansRemoved: 0, failed: 3 });
      expect(await exists(orphans)).toEqual([...orphans].sort());

      // A separately started process (no memory of the first) is handed the next day's rotation. The same files still
      // fail in it, yet it attempts exactly the later orphans, no more than the batch, and removes them.
      const second = runFreshProcess(1);
      expect(second.pid).not.toBe(first.pid);
      expect(second.pid).not.toBe(process.pid);
      expect(second.attempted).toEqual([...removable].sort());
      expect(second.summary).toMatchObject({ orphansRemoved: 2, failed: 1 });
      expect(await exists(orphans)).toEqual([...stuck].sort());

      // Queued, running and ready exports kept their rows and files, and so did the young file.
      for (const [status, id] of Object.entries(protectedByStatus)) {
        expect(await fileExists(id), `${status} export file`).toBe(true);
        const [row] = await db.select().from(dataExports).where(eq(dataExports.id, id));
        expect(row, `${status} export row`).toBeDefined();
      }
      const [readyRow] = await db.select().from(dataExports).where(eq(dataExports.id, protectedByStatus.ready));
      expect(readyRow.status).toBe("ready");
      expect(await fileExists(young)).toBe(true);
      expect([first.attempted, second.attempted].flat().some(id => [...Object.values(protectedByStatus), young].includes(id))).toBe(false);
    } finally {
      // Leave no queued or running row for a later test's real drain to build, and no file behind.
      await db.delete(dataExports).where(inArray(dataExports.id, Object.values(protectedByStatus)));
      await Promise.all([...orphans, ...Object.values(protectedByStatus), young].map(id => Promise.all(FORMATS.map(format => fs.rm(path.join(exportDir, `${id}.${format}`), { force: true })))));
    }
  }, 240_000);

  it("removes old files no ready export owns and keeps a file still being created", async () => {
    const orphan = randomUUID();
    await writePersonalExportFile(orphan, Buffer.from("{}"));
    await ageFile(orphan, 2);
    const inFlight = randomUUID();
    await writePersonalExportFile(inFlight, Buffer.from("{}"));
    const failedRow = await storedExport(keeper.id, 2, "failed");
    await fs.writeFile(path.join(exportDir, "not-an-export.txt"), "synthetic");

    const summary = await sweepPersonalExports();
    expect(summary.orphansRemoved).toBeGreaterThanOrEqual(2);
    expect(await fileExists(orphan)).toBe(false);
    expect(await fileExists(failedRow)).toBe(false);
    expect(await fileExists(inFlight)).toBe(true);
    await expect(fs.stat(path.join(exportDir, "not-an-export.txt"))).resolves.toBeDefined();
  });

  it("a sole member's erasure removes their exports, and the sweep removes a file the erasure left behind", async () => {
    await request(app).post("/api/settings/security/step-up").set("Cookie", leaver.cookie).send({ password }).expect(200);
    const created = await request(app).post("/api/settings/privacy/export").set("Cookie", leaver.cookie).send({}).expect(202);
    await drainPersonalExportQueue();
    const exportId: string = created.body.data.id;
    expect(await hasFile(exportId, "zip")).toBe(true);

    await request(app).post("/api/settings/account/delete").set("Cookie", leaver.cookie).send({ password }).expect(200);
    expect(await db.select().from(dataExports).where(eq(dataExports.id, exportId))).toHaveLength(0);
    expect(await fileExists(exportId)).toBe(false);

    // The post-commit removal is best effort: a file it failed to remove is an orphan, in either format.
    await writePersonalExportFile(exportId, Buffer.from("{\"leftover\":true}"));
    await ageFile(exportId, 2);
    await writePersonalExportFile(exportId, Buffer.from("PK-leftover"), "zip");
    await ageFile(exportId, 2, "zip");
    await sweepPersonalExports();
    expect(await fileExists(exportId)).toBe(false);
  });
});
