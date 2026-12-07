/**
 * AH-08 / R07.1: a personal-data export is a durable job. POST records a queued
 * row and its request audit in one transaction and answers 202; a worker claims
 * it (queued -> running), builds the file, and ends ready or failed. A worker
 * that died leaves a running row that is requeued, then failed once its
 * attempts run out. Real HTTP against real Postgres.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { removePersonalExportFile } from "../settings.privacy-export.files";
import { drainPersonalExportQueue, setPersonalExportAutoStart } from "../settings.privacy-export.jobs";
import { sweepPersonalExports } from "../settings.privacy-export.retention";

const password = "SyntheticExportJobs123!";
const householdId = randomUUID();
const userId = randomUUID();
const originalDir = process.env.PERSONAL_EXPORT_DIR;
const WORKER_TIMEOUT_MS = 15_000;
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;
let scratch: string;
const createdIds: string[] = [];

async function enqueue(): Promise<{ id: string; body: { data: Record<string, unknown> } }> {
  await request(app).post("/api/settings/security/step-up").set("Cookie", cookie).send({ password }).expect(200);
  const response = await request(app).post("/api/settings/privacy/export").set("Cookie", cookie).send({}).expect(202);
  createdIds.push(response.body.data.id);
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
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  });

  afterAll(async () => {
    if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
    else process.env.PERSONAL_EXPORT_DIR = originalDir;
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
    for (const id of createdIds) await removePersonalExportFile(id).catch(() => undefined);
    await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
    await db.delete(dataExports).where(eq(dataExports.userId, userId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    await db.delete(users).where(eq(users.id, userId));
    await fs.rm(scratch, { recursive: true, force: true });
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

  it("does not resurrect an export whose requester erased their account while it was queued", async () => {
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
      createdIds.push(id);
      await request(app).post("/api/settings/account/delete").set("Cookie", otherCookie).send({ password }).expect(200);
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
