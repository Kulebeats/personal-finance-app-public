/**
 * AH-08 / R07.1: a personal-data export is a durable job. POST records a queued
 * row and its request audit in one transaction and answers 202; a worker claims
 * it (queued -> running), builds the file, and ends ready or failed. A worker
 * that died leaves a running row that is requeued, then failed once its
 * attempts run out. Real HTTP against real Postgres.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import * as fs from "fs/promises";
import fsShared from "fs/promises";
import * as os from "os";
import * as path from "path";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import {
  buildClaimedExport, claimNextPersonalExport, drainPersonalExportQueue, setPersonalExportAutoStart,
  settleFailedBuild, startPersonalExportWorker,
} from "../settings.privacy-export.jobs";
import { sweepPersonalExports } from "../settings.privacy-export.retention";

const password = "SyntheticExportJobs123!";
const householdId = randomUUID();
const userId = randomUUID();
const originalDir = process.env.PERSONAL_EXPORT_DIR;
const WORKER_TIMEOUT_MS = 15_000;
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;
let scratch: string;

const stepUp = () => request(app).post("/api/settings/security/step-up").set("Cookie", cookie).send({ password }).expect(200);
const submit = () => request(app).post("/api/settings/privacy/export").set("Cookie", cookie).send({});

async function enqueue(): Promise<{ id: string; body: { data: Record<string, unknown> } }> {
  await stepUp();
  const response = await submit().expect(202);
  return { id: response.body.data.id, body: response.body };
}

const readRow = async (id: string) => (await db.select().from(dataExports).where(eq(dataExports.id, id)))[0];
const audits = (id: string) => db.select().from(auditLogs)
  .where(and(eq(auditLogs.entityType, "data_export"), eq(auditLogs.entityId, id)));
const listed = async () => (await request(app).get("/api/settings/privacy/exports").set("Cookie", cookie).expect(200)).body.data as
  { id: string; status: string; downloadUrl: string | null; expiresAt: string | null }[];
const statusOf = async (id: string) => (await listed()).find(item => item.id === id)?.status;
const download = (id: string) => request(app).get(`/api/settings/privacy/exports/${id}/download`).set("Cookie", cookie);

async function waitForStatus(id: string, wanted: string): Promise<void> {
  const deadline = Date.now() + WORKER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await readRow(id))?.status === wanted) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`export ${id} never reached ${wanted}`);
}

async function waitForRequestLocks(pid: number): Promise<void> {
  const deadline = Date.now() + WORKER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ waiting: number }>(`
      WITH RECURSIVE waiters AS (
        SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
      )
      SELECT count(*)::int AS waiting FROM waiters`, [pid]);
    if (rows[0].waiting >= 2) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Both export requests did not reach the user's row lock");
}

/** Run one production claim through settlement, even if a slow test has already spent the backoff. */
async function failOneStorageAttempt(id: string): Promise<void> {
  const claim = await claimNextPersonalExport();
  if (!claim || claim.id !== id) throw new Error("The worker did not claim the fixture export");
  try {
    await buildClaimedExport(claim);
  } catch (error) {
    await settleFailedBuild(claim, error);
    return;
  }
  throw new Error("The injected storage failure did not reach settlement");
}

async function checkDeferredRetry(id: string, attempts: number, delayMs: number): Promise<void> {
  const row = await readRow(id);
  expect(row).toMatchObject({
    status: "queued", fileUrl: null, recordCount: null,
    parameters: { attempts, storageRetries: attempts },
  });
  const { claimedAt, storageRetryAt } = row.parameters as { claimedAt: string; storageRetryAt: string };
  expect(Date.parse(storageRetryAt) - Date.parse(claimedAt)).toBeGreaterThanOrEqual(delayMs - 1);
  expect((await audits(id)).map(audit => audit.action)).toEqual(["CREATE"]);
}

async function makeStorageRetryDue(id: string): Promise<void> {
  await pool.query(`UPDATE data_exports SET parameters = parameters ||
    jsonb_build_object('storageRetryAt', to_jsonb(now() - interval '1 second')) WHERE id = $1`, [id]);
}

describe("AH-08 personal export job states", () => {
  beforeAll(async () => {
    setPersonalExportAutoStart(false);
    app = await getTestApp();
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-export-jobs-"));
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
    await db.insert(households).values({ id: householdId, name: "Synthetic export jobs", currency: "ZMW" });
    const email = `export-jobs-${userId}@example.invalid`;
    await db.insert(users).values({
      id: userId, email, username: `export-jobs-${userId}`, passwordHash: await hashPassword(password), emailVerified: true,
    });
    await db.insert(householdMembers).values({ userId, householdId, role: "owner" });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  }, 60000);

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  });

  afterAll(async () => {
    // The owned scratch directory holds every file this suite wrote; it is removed whole, and the ambient
    // PERSONAL_EXPORT_DIR is restored last so no cleanup step resolves the original root.
    try {
      await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
      await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
      await db.delete(dataExports).where(eq(dataExports.userId, userId));
      await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
      await db.delete(households).where(eq(households.id, householdId));
      await db.delete(users).where(eq(users.id, userId));
      if (scratch) await fs.rm(scratch, { recursive: true, force: true });
    } finally {
      if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
      else process.env.PERSONAL_EXPORT_DIR = originalDir;
    }
  });

  it("answers 202 with a queued item and records the row and its request audit, but no file or download", async () => {
    const { id, body } = await enqueue();
    expect(body.data).toMatchObject({ id, status: "queued", downloadUrl: null, sizeBytes: null, sections: null });
    const row = await readRow(id);
    expect(row).toMatchObject({ userId, householdId: null, exportType: "personal_data", status: "queued" });
    const rows = await audits(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId, householdId: null, action: "CREATE" });
    expect(rows[0].details).toMatchObject({ event: "requested", exportType: "personal_data" });
    expect(await statusOf(id)).toBe("queued");
    const early = await download(id);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("EXPORT_NOT_READY");
    await drainPersonalExportQueue();
  });

  it("admits only one simultaneous request for the user and accepts a new request once it is ready", async () => {
    await stepUp();
    const existing = new Set((await listed()).map(row => row.id));
    const requestAuditIds = () => db.select({ id: auditLogs.entityId }).from(auditLogs).where(and(
      eq(auditLogs.userId, userId), eq(auditLogs.entityType, "data_export"), eq(auditLogs.action, "CREATE"),
    ));
    const existingAudits = new Set((await requestAuditIds()).map(row => row.id));
    const holder = await pool.connect();
    let pending: PromiseSettledResult<Awaited<ReturnType<typeof submit>>>[] | undefined;
    let responses: Promise<PromiseSettledResult<Awaited<ReturnType<typeof submit>>>[]> | undefined;
    try {
      await holder.query("BEGIN");
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await holder.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
      responses = Promise.allSettled([submit(), submit()]);
      await waitForRequestLocks(pid);
    } finally {
      try { await holder.query("ROLLBACK"); } finally {
        holder.release();
        pending = await responses;
      }
    }
    if (!pending) throw new Error("Missing competing requests");
    const results = pending.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    expect(results.map(res => res.status).sort()).toEqual([202, 409]);
    expect(results.find(res => res.status === 409)?.body.error.code).toBe("CONFLICT");
    const id: string = results.find(res => res.status === 202)?.body.data.id;
    expect(id).toEqual(expect.any(String));
    expect((await listed()).filter(row => !existing.has(row.id)).map(row => row.id)).toEqual([id]);
    expect((await requestAuditIds()).filter(row => !existingAudits.has(row.id))).toEqual([{ id }]);
    const active = await db.select({ id: dataExports.id }).from(dataExports).where(and(
      eq(dataExports.userId, userId), eq(dataExports.exportType, "personal_data"), inArray(dataExports.status, ["queued", "running"]),
    ));
    expect(active).toEqual([{ id }]);
    expect(await audits(id)).toMatchObject([{ action: "CREATE", details: { event: "requested" } }]);

    await drainPersonalExportQueue();
    expect(await statusOf(id)).toBe("ready");
    const next = await enqueue();
    expect(next.id).not.toBe(id);
    await drainPersonalExportQueue();
    expect(await statusOf(next.id)).toBe("ready");
  }, 30_000);

  it("shows running while a worker builds the file, then ready with a checksum and a completion audit", async () => {
    const { id } = await enqueue();
    // Hold the requester's membership row so the build stops at its final lock.
    const holder = await pool.connect();
    let draining: Promise<void> | undefined;
    let isHolding = false;
    try {
      await holder.query("BEGIN");
      isHolding = true;
      await holder.query("SELECT 1 FROM household_members WHERE user_id = $1 FOR UPDATE", [userId]);
      draining = drainPersonalExportQueue();
      await waitForStatus(id, "running");
      expect(await statusOf(id)).toBe("running");
      expect((await download(id)).status).toBe(409);
      await submit().expect(409);
      await holder.query("COMMIT");
      isHolding = false;
    } finally {
      // A failed assertion must not return a connection with an open transaction or leave the worker running.
      if (isHolding) await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      await draining?.catch(() => undefined);
    }
    const row = await readRow(id);
    expect(row.status).toBe("ready");
    const manifest = row.parameters as { sha256: string; sizeBytes: number; householdId: string };
    expect(manifest).toMatchObject({ householdId, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(await statusOf(id)).toBe("ready");
    await download(id).expect(200);
    const rows = await audits(id);
    expect(rows.map(r => r.action).sort()).toEqual(["CREATE", "PROCESS", "UPDATE"]);
    const completed = rows.find(r => r.action === "UPDATE")!;
    expect(completed.details).toMatchObject({ event: "completed", sha256: manifest.sha256 });
  });

  it("two workers draining at once complete one export exactly once", async () => {
    const { id } = await enqueue();
    await Promise.all([drainPersonalExportQueue(), drainPersonalExportQueue()]);
    expect((await readRow(id)).status).toBe("ready");
    expect((await audits(id)).filter(r => r.action === "UPDATE")).toHaveLength(1);
  });

  it("marks a build that cannot write its file failed, with an audit row, and never exposes the path", async () => {
    const { id } = await enqueue();
    await fs.writeFile(path.join(scratch, "not-a-directory"), "synthetic");
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "not-a-directory", "exports");
    await drainPersonalExportQueue();
    const row = await readRow(id);
    expect(row.status).toBe("failed");
    expect(await statusOf(id)).toBe("failed");
    const failed = (await audits(id)).find(r => r.action === "UPDATE");
    expect(failed?.details).toMatchObject({ event: "failed" });
    expect(JSON.stringify([row.parameters, failed?.details, await listed()])).not.toContain(scratch);
    expect((await download(id)).status).toBe(404);
  });

  it("backs off failed staging writes and wakes a worker for a successful retry", async () => {
    const { id } = await enqueue();
    const realWrite = fsShared.writeFile;
    const stagingAttempts: string[] = [];
    vi.spyOn(fsShared, "writeFile").mockImplementation(async (target, data, options) => {
      if (typeof target === "string" && path.dirname(target) === path.join(scratch, "exports") &&
          path.basename(target).startsWith(`${id}.`) && target.endsWith(".part")) {
        stagingAttempts.push(target);
        if (stagingAttempts.length <= 2) throw Object.assign(new Error("Synthetic staging failure"), { code: "ENOSPC" });
      }
      return realWrite(target, data, options);
    });

    await failOneStorageAttempt(id);
    expect(stagingAttempts).toHaveLength(1);
    await checkDeferredRetry(id, 1, 1000);
    await pool.query(`UPDATE data_exports SET parameters = parameters ||
      jsonb_build_object('storageRetryAt', to_jsonb(now() + interval '1 hour')) WHERE id = $1`, [id]);
    await drainPersonalExportQueue();
    expect(stagingAttempts).toHaveLength(1);
    await submit().expect(409);

    await makeStorageRetryDue(id);
    await failOneStorageAttempt(id);
    expect(stagingAttempts).toHaveLength(2);
    await checkDeferredRetry(id, 2, 2000);

    // A fresh kick by itself must re-arm the timer when only future work exists.
    setPersonalExportAutoStart(true);
    try {
      startPersonalExportWorker();
      await waitForStatus(id, "ready");
    } finally {
      setPersonalExportAutoStart(false);
      await drainPersonalExportQueue();
    }
    expect(stagingAttempts).toHaveLength(3);
    expect(new Set(stagingAttempts).size).toBe(3);
    expect(await readRow(id)).toMatchObject({ status: "ready", parameters: { attempts: 3 } });
    expect((await audits(id)).filter(audit => audit.action === "UPDATE")).toMatchObject([{ details: { event: "completed" } }]);
    await download(id).expect(200);
  }, 30_000);

  it("fails and audits a permanent publish error only after all three retries, then admits a fresh request", async () => {
    const { id } = await enqueue();
    const realRename = fsShared.rename;
    const finalPath = path.join(scratch, "exports", `${id}.zip`);
    const publishAttempts: string[] = [];
    vi.spyOn(fsShared, "rename").mockImplementation(async (source, target) => {
      if (target === finalPath) {
        publishAttempts.push(String(source));
        throw Object.assign(new Error("Synthetic publish failure"), { code: "EIO" });
      }
      return realRename(source, target);
    });

    for (const [index, delayMs] of [1000, 2000, 4000].entries()) {
      await failOneStorageAttempt(id);
      expect(publishAttempts).toHaveLength(index + 1);
      await checkDeferredRetry(id, index + 1, delayMs);
      await makeStorageRetryDue(id);
    }
    await drainPersonalExportQueue();
    await drainPersonalExportQueue();
    expect(publishAttempts).toHaveLength(4);
    expect(new Set(publishAttempts).size).toBe(4);
    expect(await readRow(id)).toMatchObject({
      status: "failed", fileUrl: null, recordCount: null,
      parameters: { attempts: 4, storageRetries: 3, failure: "storage_unavailable" },
    });
    expect((await audits(id)).filter(audit => audit.action === "UPDATE")).toMatchObject([
      { details: { event: "failed", reason: "storage_unavailable" } },
    ]);
    expect((await fs.readdir(path.dirname(finalPath))).filter(name => name.startsWith(`${id}.`))).toEqual([]);
    await download(id).expect(404);

    const next = await enqueue();
    expect(next.id).not.toBe(id);
    await drainPersonalExportQueue();
    expect(await readRow(next.id)).toMatchObject({ status: "ready", parameters: { attempts: 1 } });
  });

  it("requeues a running row whose worker died and completes it", async () => {
    const { id } = await enqueue();
    await pool.query(
      `UPDATE data_exports SET status = 'running',
         parameters = parameters || jsonb_build_object('claimedAt', to_jsonb(now() - interval '2 hours'), 'attempts', 1)
       WHERE id = $1`, [id]);
    await drainPersonalExportQueue();
    const row = await readRow(id);
    expect(row.status).toBe("ready");
    expect((row.parameters as { attempts: number }).attempts).toBe(2);
  });

  it("leaves a running row that a live worker claimed moments ago alone", async () => {
    const { id } = await enqueue();
    await pool.query(
      `UPDATE data_exports SET status = 'running',
         parameters = parameters || jsonb_build_object('claimedAt', to_jsonb(now()), 'attempts', 1)
       WHERE id = $1`, [id]);
    await drainPersonalExportQueue();
    expect((await readRow(id)).status).toBe("running");
    await pool.query("UPDATE data_exports SET status = 'failed' WHERE id = $1", [id]);
  });

  it("fails a dead worker's row once its attempts are used up", async () => {
    const { id } = await enqueue();
    await pool.query(
      `UPDATE data_exports SET status = 'running',
         parameters = parameters || jsonb_build_object('claimedAt', to_jsonb(now() - interval '2 hours'), 'attempts', 3)
       WHERE id = $1`, [id]);
    await drainPersonalExportQueue();
    expect((await readRow(id)).status).toBe("failed");
    expect((await audits(id)).find(r => r.action === "UPDATE")?.details).toMatchObject({ event: "failed", reason: "attempts_exhausted" });
  });

  it.each(["initial queue", "storage backoff"])("does not resurrect an erased requester's export from the %s", async state => {
    const other = randomUUID();
    const email = `export-jobs-erased-${other}@example.invalid`;
    await db.insert(users).values({
      id: other, email, username: `export-jobs-erased-${other}`, passwordHash: await hashPassword(password), emailVerified: true,
    });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    const otherCookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
    try {
      await request(app).post("/api/settings/security/step-up").set("Cookie", otherCookie).send({ password }).expect(200);
      const queued = await request(app).post("/api/settings/privacy/export").set("Cookie", otherCookie).send({}).expect(202);
      const id = queued.body.data.id as string;
      if (state === "storage backoff") {
        const realRename = fsShared.rename;
        const finalPath = path.join(scratch, "exports", `${id}.zip`);
        vi.spyOn(fsShared, "rename").mockImplementation(async (source, target) => {
          if (target === finalPath) throw Object.assign(new Error("Synthetic publish failure before erasure"), { code: "EIO" });
          return realRename(source, target);
        });
        await failOneStorageAttempt(id);
        await checkDeferredRetry(id, 1, 1000);
      }
      await request(app).post("/api/settings/account/delete").set("Cookie", otherCookie).send({ password }).expect(200);
      if (state === "storage backoff") await makeStorageRetryDue(id);
      await drainPersonalExportQueue();
      expect(await readRow(id)).toBeUndefined();
      await expect(fs.stat(path.join(scratch, "exports", `${id}.zip`))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [other]);
      await db.delete(auditLogs).where(eq(auditLogs.userId, other));
      await db.delete(users).where(eq(users.id, other));
    }
  });
  it("publishes a job that sat queued past the retention window as ready for a full period", async () => {
    const { id } = await enqueue();
    // The worker was down for eight days: the request is older than the seven-day window.
    await pool.query("UPDATE data_exports SET created_at = now() - interval '8 days' WHERE id = $1", [id]);

    await drainPersonalExportQueue();
    await sweepPersonalExports();

    const item = (await listed()).find(entry => entry.id === id);
    expect(item).toMatchObject({ status: "ready", downloadUrl: expect.any(String) });
    // Expiry counts from publication: about seven days from now, not from the request.
    const remainingDays = (Date.parse(item!.expiresAt!) - Date.now()) / 86_400_000;
    expect(remainingDays).toBeGreaterThan(6.9);
    expect(remainingDays).toBeLessThan(7.1);
    await download(id).expect(200);
    expect((await readRow(id)).status).toBe("ready");
  });

});
