/**
 * AH-08 / R07.1: the orphan-file sweep never deletes bytes a live claim owns.
 * The sweep decides a file is an orphan from a snapshot (the listing and the
 * ready rows), then removes it by export id. Between the two, a replacement
 * claim (here on "another instance": this test publishes by hand, under the
 * writer's row lock) can stage and publish bytes for the same id. The removal
 * must therefore recheck eligibility and clean up under the export row's lock,
 * and leave a running or queued export's files alone. Real Postgres, with an
 * independent read-back of the published bytes against the row's checksum.
 * Also: the publication time that starts the retention clock is stamped only
 * once the archive is atomically in place, while the claim holds the row lock.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";

const gate = vi.hoisted(() => {
  let armed = false;
  let enter = () => undefined as void;
  let release = () => undefined as void;
  let entered = Promise.resolve();
  let released = Promise.resolve();
  const listed: string[][] = [];
  // A slow rename widens the gap between the worker's earlier writes and the archive being in place.
  const rename: { delayMs: number; renamedAt: Date | undefined; isRowLockedAfterRename: boolean | undefined } = {
    delayMs: 0, renamedAt: undefined, isRowLockedAfterRename: undefined,
  };
  return {
    listed,
    rename,
    arm() {
      armed = true;
      listed.length = 0;
      entered = new Promise<void>(resolve => { enter = resolve; });
      released = new Promise<void>(resolve => { release = resolve; });
    },
    async pass() { if (!armed) return; armed = false; enter(); await released; },
    entered: () => entered,
    isArmed: () => armed,
    release: () => release(),
  };
});
vi.mock("../settings.privacy-export.files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings.privacy-export.files")>();
  return {
    ...actual,
    // Observed from outside the worker's transaction: when the rename finished (database clock), and whether
    // the export row was still locked then (a second session's NOWAIT lock attempt is refused with 55P03).
    publishStagedPersonalExportFile: async (...args: Parameters<typeof actual.publishStagedPersonalExportFile>) => {
      if (gate.rename.delayMs <= 0) return actual.publishStagedPersonalExportFile(...args);
      await new Promise(resolve => setTimeout(resolve, gate.rename.delayMs));
      await actual.publishStagedPersonalExportFile(...args);
      const { pool: observer } = await import("../../../db");
      const { rows: [{ renamedAt }] } = await observer.query("SELECT clock_timestamp() AS \"renamedAt\"");
      gate.rename.renamedAt = renamedAt as Date;
      const probe = await observer.connect();
      try {
        await probe.query("BEGIN");
        await probe.query("SELECT 1 FROM data_exports WHERE id = $1 FOR UPDATE NOWAIT", [args[0]]);
        gate.rename.isRowLockedAfterRename = false;
      } catch (error) {
        gate.rename.isRowLockedAfterRename = (error as { code?: string }).code === "55P03";
      } finally {
        await probe.query("ROLLBACK").catch(() => undefined);
        probe.release();
      }
    },
    // The sweep's snapshot: paused right after it lists, so a publication can land before it decides.
    listPersonalExportFiles: async () => {
      const files = await actual.listPersonalExportFiles();
      gate.listed.push(files.map(file => file.exportId));
      await gate.pass();
      return files;
    },
  };
});

import {
  personalExportRoot, publishStagedPersonalExportFile, removePersonalExportFile, stagePersonalExportFile,
} from "../settings.privacy-export.files";
import { buildClaimedExport, claimNextPersonalExport, setPersonalExportAutoStart } from "../settings.privacy-export.jobs";
import { sweepPersonalExports } from "../settings.privacy-export.retention";
import { requestPersonalExport } from "../settings.privacy-export.service";

const originalDir = process.env.PERSONAL_EXPORT_DIR;
const AGED_MS = 3 * 24 * 60 * 60 * 1000;
// One deadline covers every wait of the overlap scenario; no single wait takes more than WAIT_CAP_MS of it.
// The cleanup (rollback, sweep drain) has its own reserve outside that deadline, and the test's own timeout
// exceeds the sum of both with a cushion, so a failure at any step ends in a diagnostic, not a timeout.
const SCENARIO_BUDGET_MS = 30_000;
const WAIT_CAP_MS = 15_000;
const CLEANUP_RESERVE_MS = 10_000;
const SESSION_STATEMENT_TIMEOUT_MS = 5_000;
const OVERLAP_TEST_TIMEOUT_MS = SCENARIO_BUDGET_MS + CLEANUP_RESERVE_MS + 20_000;
const userIds: string[] = [];
const householdIds: string[] = [];
const exportIds: string[] = [];
let scratch: string;

async function owner(): Promise<{ id: string; householdId: string }> {
  const id = randomUUID();
  const householdId = randomUUID();
  await db.insert(households).values({ id: householdId, name: "Synthetic retention race", currency: "ZMW" });
  await db.insert(users).values({
    id, email: `retention-race-${id}@example.invalid`, username: `retention-race-${id}`,
    passwordHash: await hashPassword("SyntheticRetentionRace123!"), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: id, householdId, role: "owner" });
  userIds.push(id);
  householdIds.push(householdId);
  return { id, householdId };
}

async function queued(): Promise<string> {
  const who = await owner();
  const item = await requestPersonalExport({ userId: who.id, householdId: who.householdId });
  exportIds.push(item.id);
  return item.id;
}

const finalPath = (id: string) => path.join(personalExportRoot(), `${id}.zip`);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const readRow = async (id: string) => (await db.select().from(dataExports).where(eq(dataExports.id, id)))[0];

/** Reject after `ms` with `message`; the timer is always cleared, so a won race leaves nothing running. */
async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const deadlineIn = (ms: number) => { const end = Date.now() + ms; return () => Math.max(end - Date.now(), 0); };

/**
 * Wait until some session is blocked by this fixture's lock holder. Throws if none ever is, if the sweep
 * finished first (a sweep that never waited on the publication proves nothing), or when the wait budget ends.
 * The probe runs on its own session, which has a statement timeout, and each probe is also raced against the budget.
 */
async function waitForSessionBlockedBy(
  probe: PoolClient, blockerPid: number, hasSweepSettled: () => boolean, remaining: () => number,
): Promise<void> {
  const waitEnd = Date.now() + Math.min(WAIT_CAP_MS, remaining());
  while (Date.now() < waitEnd) {
    if (hasSweepSettled()) throw new Error("the sweep finished without ever waiting on the publication");
    const { rows } = await withTimeout(
      probe.query("SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [blockerPid]),
      Math.max(waitEnd - Date.now(), 1), "the blocked-session probe did not return within the wait budget");
    if (rows[0].blocked > 0) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("no session was ever blocked by the publication: the sweep never reached its locked decision");
}

/** Acquire a session with a statement timeout; a late connection is released, never leaked. */
async function acquireSession(acquire: () => Promise<PoolClient>, ms: number): Promise<PoolClient> {
  const pending = acquire();
  try {
    const session = await withTimeout(pending, ms, "could not acquire a database session in time");
    await session.query(`SET statement_timeout = ${SESSION_STATEMENT_TIMEOUT_MS}`);
    return session;
  } catch (error) {
    void pending.then(late => late.release(true), () => undefined);
    throw error;
  }
}

async function writeAged(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  const old = new Date(Date.now() - AGED_MS);
  await fs.utimes(file, old, old);
}

/**
 * What the slowed rename observed, read back explicitly: the mock records it from a callback, so the reader
 * checks the values at runtime instead of relying on what the compiler thinks the last assignment was.
 */
function readRenameObservation(): { renamedAt: Date; isRowLockedAfterRename: boolean } {
  const { renamedAt, isRowLockedAfterRename } = gate.rename;
  if (!(renamedAt instanceof Date)) throw new Error("the slowed rename never recorded when it finished");
  if (typeof isRowLockedAfterRename !== "boolean") throw new Error("the slowed rename never probed the export row's lock");
  return { renamedAt, isRowLockedAfterRename };
}

type SweepSummary = Awaited<ReturnType<typeof sweepPersonalExports>>;

/**
 * A sweep that overlaps a replacement claim's publication: the sweep lists an aged file, the replacement
 * publishes under the export row's lock, and the sweep's locked decision must wait for it. Every session is
 * acquired before the sweep starts, every wait draws on one deadline, and every exit path frees the gate, the
 * lock and the sessions, then drains the sweep within its own reserve. A failed drain fails the scenario.
 */
async function runPublicationOverlap(
  acquire: () => Promise<PoolClient>,
): Promise<{ id: string; fresh: Buffer; summary: SweepSummary }> {
  const id = await queued();
  // An interrupted earlier claim left an aged file; a replacement claim now owns the export.
  await writeAged(finalPath(id), "aged bytes left by an interrupted claim");
  const claim = (await claimNextPersonalExport())!;
  expect(claim.id).toBe(id);
  const fresh = Buffer.from("bytes the replacement claim publishes");

  const remaining = deadlineIn(SCENARIO_BUDGET_MS);
  const within = () => Math.min(WAIT_CAP_MS, remaining());
  let holder: PoolClient | undefined;
  let probe: PoolClient | undefined;
  let isHolding = false;
  let sweepOutcome: Promise<{ result: SweepSummary } | { error: unknown }> | undefined;
  let hasSweepSettled = false;
  let summary: SweepSummary | undefined;
  let drainFailure: Error | undefined;
  try {
    // Acquire first: if a session is refused, no sweep has been started and nothing needs stopping.
    holder = await acquireSession(acquire, within());
    probe = await acquireSession(acquire, within());
    await holder.query("BEGIN");
    isHolding = true;
    const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");

    gate.arm();
    // The sweep's outcome is captured at once, so a failure before anyone awaits it is never an unhandled rejection.
    sweepOutcome = sweepPersonalExports().then(
      (result) => { hasSweepSettled = true; return { result }; },
      (error: unknown) => { hasSweepSettled = true; return { error }; });

    // Positive evidence 1: this exact export was in the sweep's snapshot of aged files.
    await withTimeout(gate.entered(), within(), "the sweep never listed");
    expect(gate.listed.flat()).toContain(id);

    await holder.query("SELECT 1 FROM data_exports WHERE id = $1 FOR UPDATE", [id]);
    await stagePersonalExportFile(id, claim.token, fresh);
    await publishStagedPersonalExportFile(id, claim.token, "zip");
    await holder.query(
      "UPDATE data_exports SET status = 'ready', parameters = parameters || $2::jsonb WHERE id = $1",
      [id, JSON.stringify({ kind: "personal_data", householdId: null, sha256: sha256(fresh), sizeBytes: fresh.length, sections: {}, claimToken: claim.token })]);

    gate.release();
    // Positive evidence 2: the sweep reached the locked eligibility decision for this row, and waits on the
    // publication (the holder locks only this export's row, so a session blocked by it is that decision).
    await waitForSessionBlockedBy(probe, pid, () => hasSweepSettled, remaining);
    await holder.query("COMMIT");
    isHolding = false;
    const outcome = await withTimeout(sweepOutcome, within(), "the sweep did not finish after the publication committed");
    if ("error" in outcome) throw outcome.error;
    summary = outcome.result;
  } finally {
    // Settle on every path (success, failure, timeout), within the cleanup reserve rather than the scenario deadline.
    gate.release();
    if (holder && isHolding) {
      await withTimeout(holder.query("ROLLBACK"), CLEANUP_RESERVE_MS / 2, "the lock holder could not roll back").catch(() => undefined);
    }
    // Destroying the sessions drops any lock or transaction a failed rollback left behind.
    holder?.release(true);
    probe?.release(true);
    if (sweepOutcome) {
      await withTimeout(sweepOutcome, CLEANUP_RESERVE_MS, "the sweep was still running when the scenario ended").catch((error: unknown) => {
        drainFailure = error instanceof Error ? error : new Error(String(error));
      });
    }
  }
  if (drainFailure) throw drainFailure;
  return { id, fresh, summary: summary! };
}

describe("AH-08 orphan sweep versus a replacement claim", () => {
  beforeAll(async () => {
    setPersonalExportAutoStart(false);
    await getTestApp();
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-retention-race-"));
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  }, 60000);

  afterAll(async () => {
    gate.release();
    if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
    else process.env.PERSONAL_EXPORT_DIR = originalDir;
    for (const id of exportIds) await removePersonalExportFile(id).catch(() => undefined);
    for (const id of userIds) await db.delete(auditLogs).where(eq(auditLogs.userId, id));
    for (const id of userIds) await db.delete(dataExports).where(eq(dataExports.userId, id));
    for (const id of householdIds) await db.delete(householdMembers).where(eq(householdMembers.householdId, id));
    for (const id of householdIds) await db.delete(households).where(eq(households.id, id));
    for (const id of userIds) await db.delete(users).where(eq(users.id, id));
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("makes the sweep decide under the export row's lock, so a publication in flight is never raced", async () => {
    const { id, fresh, summary } = await runPublicationOverlap(() => pool.connect());

    // The sweep settled cleanly, and the bytes on disk are the replacement's, matching the committed checksum.
    expect(summary.failed).toBe(0);
    const row = await readRow(id);
    expect(row.status).toBe("ready");
    const onDisk = await fs.readFile(finalPath(id));
    expect(sha256(onDisk)).toBe((row.parameters as { sha256: string }).sha256);
    expect(onDisk).toEqual(fresh);
  }, OVERLAP_TEST_TIMEOUT_MS);

  it("fails fast and starts no sweep when a database session cannot be acquired", async () => {
    gate.listed.length = 0;
    const startedAt = Date.now();

    await expect(runPublicationOverlap(() => Promise.reject(new Error("connection refused (synthetic)"))))
      .rejects.toThrow("connection refused (synthetic)");

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    // Nothing was started: the sweep never listed, and the gate is not left armed for the next test.
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(gate.listed).toEqual([]);
    expect(gate.isArmed()).toBe(false);
  }, OVERLAP_TEST_TIMEOUT_MS);

  it("stamps the publication time only after the archive is in place, while the claim still holds the row lock", async () => {
    const id = await queued();
    const claim = (await claimNextPersonalExport())!;
    gate.rename.renamedAt = undefined;
    gate.rename.isRowLockedAfterRename = undefined;
    gate.rename.delayMs = 400;
    try {
      expect(await buildClaimedExport(claim)).toBe("built");
    } finally {
      gate.rename.delayMs = 0;
    }

    const row = await readRow(id);
    const { publishedAt, sha256: committedSha } = row.parameters as { publishedAt?: string; sha256: string };
    expect(row.status).toBe("ready");
    const { renamedAt, isRowLockedAfterRename } = readRenameObservation();
    if (typeof publishedAt !== "string") throw new Error("the ready export carries no publishedAt");
    // Stamped after the rename finished, not before it started.
    expect(new Date(publishedAt).getTime()).toBeGreaterThanOrEqual(renamedAt.getTime());
    // The claim's row lock was still held when the rename finished, so the stamp and the status commit together.
    expect(isRowLockedAfterRename).toBe(true);
    // Stamp, ready status and the completion audit row are one transaction: the row's final version was written
    // by the same transaction that inserted the audit row (a stamp written after commit would differ).
    const { rows: [sameTx] } = await pool.query(
      `SELECT d.xmin::text = a.xmin::text AS "isSameTransaction"
         FROM data_exports d JOIN audit_logs a ON a.entity_id::text = d.id::text AND a.details->>'event' = 'completed'
        WHERE d.id = $1`, [id]);
    expect(sameTx).toEqual({ isSameTransaction: true });
    expect(sha256(await fs.readFile(finalPath(id)))).toBe(committedSha);
  });

  it("leaves a running export's staged bytes and aged leftovers alone", async () => {
    const id = await queued();
    const claim = (await claimNextPersonalExport())!;
    await stagePersonalExportFile(id, claim.token, Buffer.from("staged by the live claim"));
    const staged = path.join(personalExportRoot(), `${id}.${claim.token}.part`);
    const old = new Date(Date.now() - AGED_MS);
    await fs.utimes(staged, old, old);

    await sweepPersonalExports();

    expect(await exists(staged)).toBe(true);
  });

  it("still removes aged files of a failed export and of an export with no row", async () => {
    const failedId = await queued();
    await pool.query("UPDATE data_exports SET status = 'failed' WHERE id = $1", [failedId]);
    await writeAged(finalPath(failedId), "left by a failed export");
    const rowless = randomUUID();
    await writeAged(finalPath(rowless), "left by an erased export");

    await sweepPersonalExports();

    expect(await exists(finalPath(failedId))).toBe(false);
    expect(await exists(finalPath(rowless))).toBe(false);
  });
});
