/**
 * AH-08 / R07.1: who may finish an export, and what cleanup may remove. Real
 * Postgres. A reclaimed claim's predecessor can neither publish nor settle the
 * later attempt; cleanup after an unknown commit outcome reconciles with the row
 * and never deletes a committed archive; a restart's stranded running row is
 * recovered without waiting for the daily sweep; an erased requester's surviving
 * row fails closed; the file writers refuse an unsuitable root themselves.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import {
  ExportStorageUnavailableError, personalExportRoot, publishStagedPersonalExportFile, removePersonalExportFile,
  removeStagedPersonalExportFile, stagePersonalExportFile, writePersonalExportFile,
} from "../settings.privacy-export.files";
import {
  buildClaimedExport, claimNextPersonalExport, drainPersonalExportQueue, reconcileAfterError, setPersonalExportAutoStart,
  setPersonalExportStaleClaimMs, settleFailedBuild, startPersonalExportWorker,
} from "../settings.privacy-export.jobs";
import { requestPersonalExport } from "../settings.privacy-export.service";

const originalDir = process.env.PERSONAL_EXPORT_DIR;
const WAIT_TIMEOUT_MS = 20_000;
const userIds: string[] = [];
const householdIds: string[] = [];
let scratch: string;

async function owner(): Promise<{ id: string; householdId: string }> {
  const id = randomUUID();
  const householdId = randomUUID();
  await db.insert(households).values({ id: householdId, name: "Synthetic export ownership", currency: "ZMW" });
  await db.insert(users).values({
    id, email: `export-ownership-${id}@example.invalid`, username: `export-ownership-${id}`,
    passwordHash: await hashPassword("SyntheticExportOwnership123!"), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: id, householdId, role: "owner" });
  userIds.push(id);
  householdIds.push(householdId);
  return { id, householdId };
}

async function queued(who: { id: string; householdId: string }): Promise<string> {
  const item = await requestPersonalExport({ userId: who.id, householdId: who.householdId });
  return item.id;
}

const readRow = async (id: string) => (await db.select().from(dataExports).where(eq(dataExports.id, id)))[0];
const finalPath = (id: string) => path.join(personalExportRoot(), `${id}.zip`);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const exists = (file: string) => fs.stat(file).then(() => true, () => false);

async function waitForStatus(id: string, wanted: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await readRow(id))?.status === wanted) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`export ${id} never reached ${wanted}`);
}

describe("AH-08 export ownership and recovery", () => {
  beforeAll(async () => {
    setPersonalExportAutoStart(false);
    await getTestApp();
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-export-ownership-"));
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  }, 60000);

  afterEach(() => {
    setPersonalExportAutoStart(false);
    setPersonalExportStaleClaimMs();
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  });

  afterAll(async () => {
    // The owned scratch directory holds every file this suite wrote; it is removed whole, and the ambient
    // PERSONAL_EXPORT_DIR is restored last so no cleanup step resolves the original root.
    try {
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

  it("a reclaimed claim's predecessor can neither publish nor settle the later attempt", async () => {
    const id = await queued(await owner());
    const claimA = await claimNextPersonalExport();
    expect(claimA?.id).toBe(id);
    // Recovery requeued the stalled claim and a second worker claimed it.
    await pool.query("UPDATE data_exports SET status = 'queued' WHERE id = $1", [id]);
    const claimB = await claimNextPersonalExport();
    expect(claimB?.id).toBe(id);
    expect(claimB!.token).not.toBe(claimA!.token);

    expect(await buildClaimedExport(claimA!)).toBe("lost");
    await settleFailedBuild(claimA!, new Error("late failure of the predecessor"));

    expect(await readRow(id)).toMatchObject({ status: "running", parameters: expect.objectContaining({ claimToken: claimB!.token }) });
    expect(await exists(finalPath(id))).toBe(false);
    expect((await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, "UPDATE"))))).toHaveLength(0);

    expect(await buildClaimedExport(claimB!)).toBe("built");
    expect(await readRow(id)).toMatchObject({ status: "ready", parameters: expect.objectContaining({ claimToken: claimB!.token }) });
  });

  it("never removes a committed archive when the commit outcome is unknown", async () => {
    const id = await queued(await owner());
    const claim = (await claimNextPersonalExport())!;
    expect(await buildClaimedExport(claim)).toBe("built");
    const committed = await fs.readFile(finalPath(id));
    const manifest = (await readRow(id)).parameters as { sha256: string };

    expect(await reconcileAfterError(claim, manifest.sha256)).toBe("committed");
    // A different attempt's checksum is not this archive's: touch nothing.
    expect(await reconcileAfterError(claim, sha256(Buffer.from("another attempt")))).toBe("unknown");
    expect(await fs.readFile(finalPath(id))).toEqual(committed);
  });

  it("removes only an uncommitted attempt's own bytes, and leaves foreign bytes alone", async () => {
    const who = await owner();
    const id = await queued(who);
    const claim = (await claimNextPersonalExport())!;
    const ours = Buffer.from("bytes this attempt staged and published, but never committed");
    await stagePersonalExportFile(id, claim.token, ours);
    await publishStagedPersonalExportFile(id, claim.token, "zip");
    await stagePersonalExportFile(id, claim.token, ours);

    expect(await reconcileAfterError(claim, sha256(ours))).toBe("uncommitted");
    expect(await exists(finalPath(id))).toBe(false);
    expect((await fs.readdir(personalExportRoot())).filter(name => name.startsWith(id))).toEqual([]);

    await fs.writeFile(finalPath(id), "someone else's bytes");
    expect(await reconcileAfterError(claim, sha256(ours))).toBe("uncommitted");
    expect(await fs.readFile(finalPath(id), "utf8")).toBe("someone else's bytes");
  });

  it("recovers a row a restart stranded as running without waiting for the daily sweep", async () => {
    const id = await queued(await owner());
    setPersonalExportStaleClaimMs(300);
    setPersonalExportAutoStart(true);
    // The previous process claimed it a moment ago and died; its claim is not stale yet.
    await pool.query(
      `UPDATE data_exports SET status = 'running',
         parameters = parameters || jsonb_build_object('claimedAt', to_jsonb(now()), 'claimToken', gen_random_uuid()::text, 'attempts', 1)
       WHERE id = $1`, [id]);

    startPersonalExportWorker();
    await waitForStatus(id, "ready");

    expect((await readRow(id)).parameters).toMatchObject({ attempts: 2 });
  });

  it("fails an export whose requester was erased but whose row survived, and writes nothing", async () => {
    const who = await owner();
    const id = await queued(who);
    await pool.query("UPDATE users SET erased_at = now() WHERE id = $1", [who.id]);

    await drainPersonalExportQueue();

    expect(await readRow(id)).toMatchObject({ status: "failed", parameters: expect.objectContaining({ failure: "requester_erased" }) });
    expect(await exists(finalPath(id))).toBe(false);
  });

  it("makes the file writers themselves refuse a root inside uploads/", async () => {
    const insideUploads = path.join(process.cwd(), "uploads", `personal-exports-${randomUUID()}`);
    process.env.PERSONAL_EXPORT_DIR = insideUploads;
    const id = randomUUID();
    try {
      await expect(writePersonalExportFile(id, Buffer.from("x"), "zip")).rejects.toBeInstanceOf(ExportStorageUnavailableError);
      await expect(stagePersonalExportFile(id, randomUUID(), Buffer.from("x"))).rejects.toBeInstanceOf(ExportStorageUnavailableError);
      await expect(fs.stat(insideUploads)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(insideUploads, { recursive: true, force: true });
    }
  });

  it("refuses a root that reaches uploads/ through a link", async () => {
    const uploads = path.join(process.cwd(), "uploads");
    await fs.mkdir(uploads, { recursive: true });
    const link = path.join(scratch, "link-to-uploads");
    await fs.symlink(uploads, link, process.platform === "win32" ? "junction" : "dir");
    try {
      process.env.PERSONAL_EXPORT_DIR = path.join(link, `personal-exports-${randomUUID()}`);
      await expect(stagePersonalExportFile(randomUUID(), randomUUID(), Buffer.from("x"))).rejects.toBeInstanceOf(ExportStorageUnavailableError);
      expect((await fs.readdir(uploads)).filter(name => name.startsWith("personal-exports-"))).toEqual([]);
    } finally {
      // Remove the link itself, never its target: the recursive scratch removal in afterAll must not follow it into uploads/.
      await fs.unlink(link);
    }
  });

  it("serializes cleanup with a publication that commits meanwhile, and keeps the committed archive", async () => {
    const id = await queued(await owner());
    const claimA = (await claimNextPersonalExport())!;
    // A stalled; recovery requeued the row and a later claim is publishing.
    await pool.query("UPDATE data_exports SET status = 'queued' WHERE id = $1", [id]);
    const claimB = (await claimNextPersonalExport())!;
    const bytesB = Buffer.from("archive the later claim publishes");
    const holder = await pool.connect();
    let isHolding = false;
    let reconciling: Promise<string> | undefined;
    try {
      await holder.query("BEGIN");
      isHolding = true;
      const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
      await holder.query("SELECT 1 FROM data_exports WHERE id = $1 FOR UPDATE", [id]);
      await stagePersonalExportFile(id, claimB.token, bytesB);
      await publishStagedPersonalExportFile(id, claimB.token, "zip");
      await holder.query(
        "UPDATE data_exports SET status = 'ready', parameters = parameters || $2::jsonb WHERE id = $1",
        [id, JSON.stringify({ kind: "personal_data", householdId: null, sha256: sha256(bytesB), sizeBytes: bytesB.length, sections: {}, claimToken: claimB.token })]);

      // The predecessor built the same bytes; its cleanup must wait for the publication's row lock.
      reconciling = reconcileAfterError(claimA, sha256(bytesB));
      const outcome = await Promise.race([reconciling, new Promise<string>(resolve => setTimeout(() => resolve("waiting"), 700))]);
      expect(outcome).toBe("waiting");
      const { rows } = await pool.query("SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
      expect(rows[0].blocked).toBeGreaterThan(0);
      await holder.query("COMMIT");
      isHolding = false;
    } finally {
      if (isHolding) await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      // Drain the contender even when an assertion above failed, so nothing is left running into teardown.
      await reconciling?.catch(() => undefined);
    }

    expect(await reconciling).toBe("unknown");
    expect(await fs.readFile(finalPath(id))).toEqual(bytesB);
    expect(await readRow(id)).toMatchObject({ status: "ready", parameters: expect.objectContaining({ claimToken: claimB.token }) });
  });

  it("recovers from the earliest claim expiry, not the youngest", async () => {
    const early = await queued(await owner());
    const late = await queued(await owner());
    setPersonalExportStaleClaimMs(4000);
    setPersonalExportAutoStart(true);
    const mark = (id: string, ageMs: number) => pool.query(
      `UPDATE data_exports SET status = 'running',
         parameters = parameters || jsonb_build_object('claimedAt', to_jsonb(now() - ($2::float8 * interval '1 millisecond')),
           'claimToken', gen_random_uuid()::text, 'attempts', 1)
       WHERE id = $1`, [id, ageMs]);
    await mark(early, 3500);
    await mark(late, 0);

    startPersonalExportWorker();
    // The early claim expires in 0.5 s; waiting for the late one (4 s) would miss this window.
    await waitForStatus(early, "ready", 3500);
    expect((await readRow(late)).status).toBe("running");
  });

  it("propagates a failure to remove an attempt's staged bytes", async () => {
    const id = randomUUID();
    const token = randomUUID();
    await fs.mkdir(personalExportRoot(), { recursive: true });
    // A directory cannot be unlinked: a non-ENOENT failure that must not be swallowed.
    const blocked = path.join(personalExportRoot(), `${id}.${token}.part`);
    await fs.mkdir(blocked);
    try {
      await expect(removeStagedPersonalExportFile(id, token)).rejects.toBeDefined();
      await expect(removePersonalExportFile(id)).rejects.toBeDefined();
    } finally {
      await fs.rm(blocked, { recursive: true, force: true });
    }
  });

});
