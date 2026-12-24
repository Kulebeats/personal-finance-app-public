import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_EXPORT_JSON_ENTRY } from "@shared/personal-data-export";
import { accounts, auditLogs, dataExports, householdMembers, securityAuditLogs, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { drainPersonalExportQueue, setPersonalExportAutoStart } from "../settings.privacy-export.jobs";
import { readStoredZip } from "./personal-export-archive-reader";

type Actor = { app: SignedHousehold["app"]; headers: Record<string, string> };

const password = "SyntheticAccountOnlyRelease123!";
const fileGate = vi.hoisted(() => ({ afterRead: undefined as ((id: string) => Promise<void>) | undefined }));
vi.mock("../settings.privacy-export.files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings.privacy-export.files")>();
  return {
    ...actual,
    readPersonalExportFile: async (...args: Parameters<typeof actual.readPersonalExportFile>) => {
      const bytes = await actual.readPersonalExportFile(...args);
      await fileGate.afterRead?.(args[0]);
      return bytes;
    },
  };
});

let scratch: string | undefined;
let formerHousehold: SignedHousehold | undefined;
let memberId: string | undefined;
let inFlight: Promise<unknown>[] = [];

async function fixture() {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-ah08-account-only-release-"));
  const exportDir = path.join(scratch, "exports");
  vi.stubEnv("PERSONAL_EXPORT_DIR", exportDir);
  setPersonalExportAutoStart(false);

  const owner = await createSignedHousehold("ah08-release-owner", "ZMW");
  formerHousehold = owner;
  const ownerAccount = await insertAccount(owner);
  const id = randomUUID();
  memberId = id;
  const email = `ah08-release-member-${id}@example.invalid`;
  await db.insert(users).values({
    id, email, username: `ah08-release-member-${id}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ householdId: owner.householdId, userId: id, role: "member" });
  const login = await request(owner.app).post("/api/auth/login").send({ email, password }).expect(200);
  const cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  const accountOnly = { app: owner.app, headers: { Cookie: cookie, "X-Capital-Subject": id } };
  const inHousehold = { ...accountOnly, headers: { ...accountOnly.headers, "X-Capital-Household": owner.householdId } };
  return { id, email, owner, ownerAccount, exportDir, accountOnly, inHousehold };
}

function leave(actor: Actor) {
  return request(actor.app).post("/api/household/leave").set(actor.headers).expect(200);
}

function stepUp(actor: Actor) {
  return request(actor.app).post("/api/settings/security/step-up").set(actor.headers).send({ password }).expect(200);
}

async function buildExport(actor: Actor) {
  await stepUp(actor);
  const queued = await request(actor.app).post("/api/settings/privacy/export").set(actor.headers).send({}).expect(202);
  const id: string = queued.body.data.id;
  await drainPersonalExportQueue();
  const [row] = await db.select().from(dataExports).where(eq(dataExports.id, id));
  expect(row).toMatchObject({ householdId: null, status: "ready", fileFormat: "zip" });
  return { id, manifest: row.parameters as { householdId: string | null; sha256: string } };
}

function download(actor: Actor, id: string) {
  return request(actor.app).get(`/api/settings/privacy/exports/${id}/download`).set(actor.headers)
    .buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => done(null, Buffer.concat(chunks)));
    });
}

function releaseAudits(id: string) {
  return db.select({ id: auditLogs.id, details: auditLogs.details }).from(auditLogs)
    .where(and(eq(auditLogs.entityId, id), eq(auditLogs.entityType, "data_export"), eq(auditLogs.action, "PROCESS")));
}

async function changeAfterRead(actor: Actor, id: string, change: () => Promise<void>) {
  let entered!: () => void;
  const read = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  fileGate.afterRead = async readId => {
    if (readId !== id) return;
    entered();
    await released;
  };
  const pending = download(actor, id).then(response => response);
  inFlight = [pending];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Account-only download fixture timed out")), 12_000);
  });
  try {
    await Promise.race([read, deadline, pending.then(() => { throw new Error("Download settled before the file gate"); })]);
    const changePending = change();
    inFlight.push(changePending);
    await Promise.race([changePending, deadline]);
  } finally {
    clearTimeout(timer);
    release();
    fileGate.afterRead = undefined;
    await Promise.allSettled(inFlight);
    inFlight = [];
  }
  return pending;
}

afterEach(async () => {
  // If the test itself times out, drain the actual requests before deleting their fixture.
  await Promise.allSettled(inFlight);
  try {
    if (memberId) {
      await db.delete(dataExports).where(eq(dataExports.userId, memberId));
      await db.delete(householdMembers).where(eq(householdMembers.userId, memberId));
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [memberId]);
      await db.delete(auditLogs).where(eq(auditLogs.userId, memberId));
      await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, memberId));
      await db.delete(users).where(eq(users.id, memberId));
    }
    await formerHousehold?.cleanup();
  } finally {
    try {
      if (scratch) await fs.rm(scratch, { recursive: true, force: true });
    } finally {
      vi.unstubAllEnvs();
      setPersonalExportAutoStart(true);
      scratch = undefined;
      formerHousehold = undefined;
      memberId = undefined;
    }
  }
});

describe("AH-08 signed account-only export release", () => {
  it("refuses buffers held during a former member's erasure and preserves ordinary downloads", async () => {
    const actor = await fixture();
    const shared = await buildExport(actor.inHousehold);
    expect(shared.manifest.householdId).toBe(actor.owner.householdId);
    const sharedDownload = await download(actor.inHousehold, shared.id).expect(200);
    expect(createHash("sha256").update(sharedDownload.body).digest("hex")).toBe(shared.manifest.sha256);

    await leave(actor.inHousehold);
    await download(actor.accountOnly, shared.id).expect(404);
    expect(await releaseAudits(shared.id)).toHaveLength(1);

    const own = await buildExport(actor.accountOnly);
    expect(own.manifest.householdId).toBeNull();
    const before = await download(actor.accountOnly, own.id).expect(200);
    expect(createHash("sha256").update(before.body).digest("hex")).toBe(own.manifest.sha256);
    expect(before.headers["content-disposition"]).toContain(`personal-data-export-${own.id}.zip`);
    const zip = readStoredZip(before.body);
    const document = JSON.parse(zip.get(PERSONAL_EXPORT_JSON_ENTRY)!.data.toString("utf8"));
    expect(document).toMatchObject({
      householdId: null, memberships: [], accounts: [], transactions: [], profile: { email: actor.email },
    });
    const beforeAudits = await releaseAudits(own.id);
    expect(beforeAudits).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ event: "download", sourceHouseholdId: null }) }),
    ]);

    await stepUp(actor.accountOnly);
    const refused = await changeAfterRead(actor.accountOnly, own.id, async () => {
      await request(actor.accountOnly.app).post("/api/settings/account/delete").set(actor.accountOnly.headers)
        .send({ password }).expect(200);
      const [user] = await db.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, actor.id));
      expect(user?.erasedAt).toBeInstanceOf(Date);
      expect(await db.select().from(dataExports).where(eq(dataExports.userId, actor.id))).toEqual([]);
      for (const item of [shared, own]) {
        await expect(fs.stat(path.join(actor.exportDir, `${item.id}.zip`))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });

    expect(refused.status).toBe(404);
    expect(refused.headers["content-disposition"]).toBeUndefined();
    expect(JSON.parse(refused.body.toString("utf8"))).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(await releaseAudits(own.id)).toEqual(beforeAudits);
    const [kept] = await db.select({ ownerUserId: accounts.ownerUserId, balance: accounts.balance })
      .from(accounts).where(eq(accounts.id, actor.ownerAccount));
    expect(kept).toEqual({ ownerUserId: actor.owner.userId, balance: "100.00" });
  }, 60_000);

  it("refuses a row expired after reading the archive while the actor is still live", async () => {
    const actor = await fixture();
    await leave(actor.inHousehold);
    const own = await buildExport(actor.accountOnly);
    expect(own.manifest.householdId).toBeNull();

    const refused = await changeAfterRead(actor.accountOnly, own.id, async () => {
      const changed = await db.update(dataExports).set({ status: "expired" })
        .where(and(eq(dataExports.id, own.id), eq(dataExports.userId, actor.id)))
        .returning({ id: dataExports.id });
      expect(changed).toEqual([{ id: own.id }]);
    });

    expect(refused.status).toBe(410);
    expect(refused.headers["content-disposition"]).toBeUndefined();
    expect(JSON.parse(refused.body.toString("utf8"))).toMatchObject({ error: { code: "EXPORT_EXPIRED" } });
    expect(await releaseAudits(own.id)).toEqual([]);
  }, 45_000);

  it("refuses a ready archive whose manifest ages past retention after the file read", async () => {
    const actor = await fixture();
    await leave(actor.inHousehold);
    const own = await buildExport(actor.accountOnly);
    expect(own.manifest.householdId).toBeNull();

    const refused = await changeAfterRead(actor.accountOnly, own.id, async () => {
      const changed = await db.update(dataExports).set({
        parameters: sql`jsonb_set(${dataExports.parameters}, '{publishedAt}', to_jsonb(clock_timestamp() - interval '8 days'), false)`,
      }).where(and(eq(dataExports.id, own.id), eq(dataExports.userId, actor.id), eq(dataExports.status, "ready")))
        .returning({
          id: dataExports.id,
          status: dataExports.status,
          sha256: sql<string>`${dataExports.parameters}->>'sha256'`,
          pastRetention: sql<boolean>`(${dataExports.parameters}->>'publishedAt')::timestamptz <= clock_timestamp() - interval '7 days'`,
        });
      expect(changed).toEqual([{ id: own.id, status: "ready", sha256: own.manifest.sha256, pastRetention: true }]);
    });

    expect(refused.status).toBe(410);
    expect(refused.headers["content-type"]).toMatch(/^application\/json\b/);
    expect(refused.headers["content-disposition"]).toBeUndefined();
    expect(JSON.parse(refused.body.toString("utf8"))).toMatchObject({ error: { code: "EXPORT_EXPIRED" } });
    expect(await releaseAudits(own.id)).toEqual([]);
  }, 45_000);

  it("refuses buffered bytes after the ready manifest checksum is replaced", async () => {
    const actor = await fixture();
    await leave(actor.inHousehold);
    const own = await buildExport(actor.accountOnly);
    expect(own.manifest.householdId).toBeNull();
    const replacementSha = createHash("sha256").update("Synthetic replacement manifest digest").digest("hex");
    expect(replacementSha).not.toBe(own.manifest.sha256);

    const refused = await changeAfterRead(actor.accountOnly, own.id, async () => {
      const changed = await db.update(dataExports).set({
        parameters: sql`jsonb_set(${dataExports.parameters}, '{sha256}', to_jsonb(${replacementSha}::text), false)`,
      }).where(and(eq(dataExports.id, own.id), eq(dataExports.userId, actor.id), eq(dataExports.status, "ready")))
        .returning({ id: dataExports.id, status: dataExports.status, sha256: sql<string>`${dataExports.parameters}->>'sha256'` });
      expect(changed).toEqual([{ id: own.id, status: "ready", sha256: replacementSha }]);
      const file = await fs.readFile(path.join(actor.exportDir, `${own.id}.zip`));
      expect(createHash("sha256").update(file).digest("hex")).toBe(own.manifest.sha256);
    });

    expect(refused.status).toBe(404);
    expect(refused.headers["content-type"]).toMatch(/^application\/json\b/);
    expect(refused.headers["content-disposition"]).toBeUndefined();
    expect(JSON.parse(refused.body.toString("utf8"))).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(await releaseAudits(own.id)).toEqual([]);
  }, 45_000);
});
