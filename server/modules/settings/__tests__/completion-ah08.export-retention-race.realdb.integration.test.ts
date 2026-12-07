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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  let hold = Promise.resolve();
  let endHold = () => undefined as void;
  let settleHold = Promise.resolve();
  let endSettleHold = () => undefined as void;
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
    /** Open the gate AND disarm it, so a sweep that has not reached the gate yet never stops at it later. */
    release() { armed = false; release(); },
    /** Everything back to idle: disarmed, open, nothing waiting on the gate. */
    reset() { armed = false; release(); enter(); },
    /** A listing that never returns until endListingHold(): a sweep the fixture cannot drain. */
    holdListing() { hold = new Promise<void>(resolve => { endHold = resolve; }); },
    endListingHold() { endHold(); },
    listingHold: () => hold,
    /** A second stall AFTER the listing is released: the sweep stays unsettled until endSettleHold(). */
    holdSettle() { settleHold = new Promise<void>(resolve => { endSettleHold = resolve; }); },
    endSettleHold() { endSettleHold(); },
    settleHold: () => settleHold,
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
      await gate.listingHold();
      await gate.pass();
      await gate.settleHold();
      return files;
    },
  };
});

import {
  personalExportRoot, publishStagedPersonalExportFile, stagePersonalExportFile,
} from "../settings.privacy-export.files";
import { buildClaimedExport, claimNextPersonalExport, setPersonalExportAutoStart } from "../settings.privacy-export.jobs";
import { sweepPersonalExports } from "../settings.privacy-export.retention";
import { requestPersonalExport } from "../settings.privacy-export.service";

const originalDir = process.env.PERSONAL_EXPORT_DIR;
const restoreEnvExportDir = (dir: string | undefined) => {
  if (dir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
  else process.env.PERSONAL_EXPORT_DIR = dir;
};
const AGED_MS = 3 * 24 * 60 * 60 * 1000;
// One deadline covers every wait of the overlap scenario; no single wait takes more than WAIT_CAP_MS of it.
// The cleanup (rollback, then sweep drain) shares ONE reserve outside that deadline, and the test's own timeout
// exceeds the sum of both with a cushion, so a failure at any step ends in a diagnostic, not a timeout.
const SCENARIO_BUDGET_MS = 30_000;
const WAIT_CAP_MS = 15_000;
const CLEANUP_RESERVE_MS = 10_000;
const SESSION_STATEMENT_TIMEOUT_MS = 5_000;
const CLEANUP_SLACK_MS = 250;
const RECOVERY_DEADLINE_MS = 10_000;
const OVERLAP_TEST_TIMEOUT_MS = SCENARIO_BUDGET_MS + CLEANUP_RESERVE_MS + 20_000;
const userIds: string[] = [];
const householdIds: string[] = [];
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
  probe: PoolClient, blockerPid: number, hasSweepSettled: () => boolean, remaining: () => number, capMs: number,
): Promise<void> {
  const waitEnd = Date.now() + Math.min(capMs, remaining());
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

/** Who held which resource and who let it go: asserted by the witnesses, and printed by a failure. */
interface Custody { events: string[]; cleanupMs?: number }
const newCustody = (): Custody => ({ events: [] });

class SessionSetupError extends Error {
  constructor(readonly step: "acquisition" | "initialization", readonly session: string, cause: unknown) {
    super(`${step} of the ${session} session failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "SessionSetupError";
  }
}

interface ScenarioOptions {
  acquire: () => Promise<PoolClient>;
  initialize: (session: PoolClient) => Promise<void>;
  setupTimeoutMs: number;
  waitCapMs: number;
  cleanupReserveMs: number;
  custody: Custody;
}
const scenarioOptions = (custody: Custody = newCustody()): ScenarioOptions => ({
  acquire: () => pool.connect(),
  initialize: async (session) => { await session.query(`SET statement_timeout = ${SESSION_STATEMENT_TIMEOUT_MS}`); },
  setupTimeoutMs: WAIT_CAP_MS, waitCapMs: WAIT_CAP_MS, cleanupReserveMs: CLEANUP_RESERVE_MS, custody,
});

/**
 * Acquire and initialize a session, both under the scenario deadline. Until this returns, the session is
 * custody of this function: on an initialization failure or timeout it destroys the client itself with
 * release(true), and a connection that arrives after an acquisition timeout is destroyed on arrival.
 */
async function acquireSession(name: string, options: ScenarioOptions, remaining: () => number): Promise<PoolClient> {
  const budgetMs = () => Math.min(options.setupTimeoutMs, remaining());
  const pending = options.acquire();
  let session: PoolClient;
  try {
    session = await withTimeout(pending, budgetMs(), "timed out waiting for a connection");
  } catch (error) {
    void pending.then((late) => {
      late.release(true);
      options.custody.events.push(`${name}: late connection destroyed by acquireSession (release(true))`);
    }, () => undefined);
    options.custody.events.push(`${name}: acquisition failed; no session owned`);
    throw new SessionSetupError("acquisition", name, error);
  }
  try {
    await withTimeout(options.initialize(session), budgetMs(), "timed out initializing the session");
  } catch (error) {
    session.release(true);
    options.custody.events.push(`${name}: initialization failed; session destroyed by acquireSession (release(true))`);
    throw new SessionSetupError("initialization", name, error);
  }
  options.custody.events.push(`${name}: session handed to the scenario`);
  return session;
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

/** Track every client handed out and spy on its release, so who destroyed it is checkable. */
function trackedAcquire() {
  const releases: Array<ReturnType<typeof vi.spyOn>> = [];
  return {
    releases,
    acquire: async () => {
      const client = await pool.connect();
      releases.push(vi.spyOn(client, "release"));
      return client;
    },
  };
}
type SweepResult = { result: SweepSummary } | { error: unknown };

/** Everything the scenario owns once setup has handed it over. */
interface Owned { holder?: PoolClient; probe?: PoolClient; isHolding: boolean; sweep?: Promise<SweepResult> }

/**
 * A sweep the fixture started and could not drain. The ACTUAL pending promise is kept at suite scope: until it
 * settles, every fixture consumer and the destructive cleanup refuse to run, so nothing overlaps that sweep.
 */
interface UnsettledSweep { promise: Promise<SweepResult>; hasSettled: boolean }
let unsettledSweep: UnsettledSweep | undefined;

/**
 * Refuse (fail closed) from the moment the fixture could not drain a sweep until recoverUnsettledSweep has
 * awaited that sweep: even a sweep that settled by itself does not reopen the fixture without that await.
 */
function assertFixtureIdle(): void {
  if (unsettledSweep) throw new Error("refusing to reuse the fixture: a previous overlap scenario's sweep was not drained");
}

/**
 * Release the injected listing hold and AWAIT that exact sweep's settlement before resetting the gate; no
 * timed sleep. If it has not settled by the deadline, throw and stay closed: the record is kept, so every
 * consumer and the cleanup keep refusing until the promise really settles.
 */
async function recoverUnsettledSweep(deadlineMs: number): Promise<void> {
  const pending = unsettledSweep;
  if (!pending) return;
  gate.endListingHold();
  await withTimeout(pending.promise, deadlineMs, "the undrained sweep did not settle by the recovery deadline; the fixture stays closed");
  gate.reset();
  unsettledSweep = undefined;
}

interface OwnedFixture {
  userIds: string[]; householdIds: string[];
  /** The scratch directory this fixture created; PERSONAL_EXPORT_DIR points inside it until cleanup is done. */
  scratchDir: string;
  restoreExportDir: () => void;
}

/**
 * Remove what the fixture owns. The export root stays pointed at the owned scratch directory through the whole
 * cleanup (database rows, then the recursive removal of every file the fixture wrote there) and is restored
 * only in the finally, so no cleanup step ever resolves the original or default root.
 */
async function destroyOwnedFixture(owned: OwnedFixture): Promise<void> {
  try {
    for (const id of owned.userIds) await db.delete(auditLogs).where(eq(auditLogs.userId, id));
    for (const id of owned.userIds) await db.delete(dataExports).where(eq(dataExports.userId, id));
    for (const id of owned.householdIds) await db.delete(householdMembers).where(eq(householdMembers.householdId, id));
    for (const id of owned.householdIds) await db.delete(households).where(eq(households.id, id));
    for (const id of owned.userIds) await db.delete(users).where(eq(users.id, id));
    await fs.rm(owned.scratchDir, { recursive: true, force: true });
  } finally {
    owned.restoreExportDir();
  }
}

/** The fixture's destructive cleanup runs only once no sweep of the fixture is running. */
async function cleanupFixtureOrRefuse(destroy: () => Promise<void>, recoveryDeadlineMs: number): Promise<void> {
  await recoverUnsettledSweep(recoveryDeadlineMs);
  await destroy();
}

/**
 * Free everything the scenario owns, under ONE cleanup deadline shared by the steps: open and disarm the gate,
 * roll back the holder, destroy both sessions (which drops any lock a failed rollback left), then drain the
 * sweep. A sweep that is still running afterwards is reported, never ignored: its pending promise is kept in
 * `unsettledSweep` and the fixture stays closed until that promise settles.
 */
async function settleOwned(owned: Owned, options: ScenarioOptions): Promise<Error | undefined> {
  const { custody } = options;
  const cleanupStartedAt = Date.now();
  const cleanupRemaining = deadlineIn(options.cleanupReserveMs);
  gate.reset();
  if (owned.holder && owned.isHolding) {
    try {
      await withTimeout(owned.holder.query("ROLLBACK"), cleanupRemaining(), "the lock holder could not roll back in time");
      custody.events.push("holder: transaction rolled back by scenario cleanup");
    } catch (error) {
      custody.events.push(`holder: rollback failed (${error instanceof Error ? error.message : String(error)}); destroying the session drops its lock`);
    }
  }
  for (const [name, session] of [["holder", owned.holder], ["probe", owned.probe]] as const) {
    if (!session) continue;
    session.release(true);
    custody.events.push(`${name}: session destroyed by scenario cleanup (release(true))`);
  }
  try {
    if (owned.sweep) await withTimeout(owned.sweep, cleanupRemaining(), "the sweep was still running when the cleanup deadline ended");
    if (owned.sweep) custody.events.push("sweep: drained by scenario cleanup");
    return undefined;
  } catch (error) {
    if (owned.sweep) {
      const record: UnsettledSweep = { promise: owned.sweep, hasSettled: false };
      void owned.sweep.then(() => { record.hasSettled = true; });
      unsettledSweep = record;
    }
    custody.events.push("sweep: STILL RUNNING after the cleanup deadline; the fixture is closed until it settles");
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    custody.cleanupMs = Date.now() - cleanupStartedAt;
  }
}

/**
 * A sweep that overlaps a replacement claim's publication: the sweep lists an aged file, the replacement
 * publishes under the export row's lock, and the sweep's locked decision must wait for it. Every session is
 * acquired and initialized before the sweep starts, every wait draws on one deadline, and every exit path
 * frees the gate, the lock and the sessions, then drains the sweep within one shared cleanup reserve. If the
 * scenario failed AND the drain failed, both errors are kept (an AggregateError).
 */
async function runPublicationOverlap(
  options: ScenarioOptions = scenarioOptions(),
): Promise<{ id: string; fresh: Buffer; summary: SweepSummary }> {
  assertFixtureIdle();
  const id = await queued();
  // An interrupted earlier claim left an aged file; a replacement claim now owns the export.
  await writeAged(finalPath(id), "aged bytes left by an interrupted claim");
  const claim = (await claimNextPersonalExport())!;
  expect(claim.id).toBe(id);
  // The sweep's candidate snapshot now leaves out every export that owns files (ready, queued or running), so an
  // export that is still running is never a candidate. To keep exercising the LOCKED decision, the row reads as a
  // non-owning one when the sweep takes its snapshot. This SIMULATES a stale snapshot: no production transition
  // takes an export from file-owning to non-owning and back (failed is terminal), so the locked decision is
  // defence in depth against a snapshot that is stale for any reason. The publication below then commits the row
  // to ready under the row lock, and the sweep must wait for it and keep the file.
  await pool.query("UPDATE data_exports SET status = 'failed' WHERE id = $1", [id]);
  const fresh = Buffer.from("bytes the replacement claim publishes");

  const remaining = deadlineIn(SCENARIO_BUDGET_MS);
  const within = () => Math.min(options.waitCapMs, remaining());
  const owned: Owned = { isHolding: false };
  let hasSweepSettled = false;
  let summary: SweepSummary | undefined;
  let failure: { error: unknown } | undefined;
  try {
    // Set up first: if a session is refused, no sweep has been started and nothing needs stopping.
    owned.holder = await acquireSession("holder", options, remaining);
    owned.probe = await acquireSession("probe", options, remaining);
    await owned.holder.query("BEGIN");
    owned.isHolding = true;
    const { rows: [{ pid }] } = await owned.holder.query("SELECT pg_backend_pid() AS pid");

    gate.arm();
    // The sweep's outcome is captured at once, so a failure before anyone awaits it is never an unhandled rejection.
    const sweep = sweepPersonalExports().then(
      (result): SweepResult => { hasSweepSettled = true; return { result }; },
      (error: unknown): SweepResult => { hasSweepSettled = true; return { error }; });
    owned.sweep = sweep;

    // Positive evidence 1: this exact export was in the sweep's snapshot of aged files.
    await withTimeout(gate.entered(), within(), "the sweep never listed");
    expect(gate.listed.flat()).toContain(id);

    await owned.holder.query("SELECT 1 FROM data_exports WHERE id = $1 FOR UPDATE", [id]);
    await stagePersonalExportFile(id, claim.token, fresh);
    await publishStagedPersonalExportFile(id, claim.token, "zip");
    await owned.holder.query(
      "UPDATE data_exports SET status = 'ready', parameters = parameters || $2::jsonb WHERE id = $1",
      [id, JSON.stringify({ kind: "personal_data", householdId: null, sha256: sha256(fresh), sizeBytes: fresh.length, sections: {}, claimToken: claim.token })]);

    gate.release();
    // Positive evidence 2: the sweep reached the locked eligibility decision for this row, and waits on the
    // publication (the holder locks only this export's row, so a session blocked by it is that decision).
    await waitForSessionBlockedBy(owned.probe, pid, () => hasSweepSettled, remaining, options.waitCapMs);
    await owned.holder.query("COMMIT");
    owned.isHolding = false;
    const outcome = await withTimeout(sweep, within(), "the sweep did not finish after the publication committed");
    if ("error" in outcome) throw outcome.error;
    summary = outcome.result;
  } catch (error) {
    failure = { error };
  }
  // Not in a finally: the drain result must be combined with the scenario's own error, never replace or lose it.
  const drainFailure = await settleOwned(owned, options);
  if (failure && drainFailure) throw new AggregateError([failure.error, drainFailure], "the scenario failed and its sweep could not be drained");
  if (failure) throw failure.error;
  // A scenario that got this far awaited its sweep to the end, so it is already drained: nothing else can fail here.
  return { id, fresh, summary: summary! };
}

describe("AH-08 orphan sweep versus a replacement claim", () => {
  beforeAll(async () => {
    setPersonalExportAutoStart(false);
    await getTestApp();
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-retention-race-"));
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  }, 60000);

  // Every test starts only when no sweep of this fixture is still running.
  beforeEach(() => { assertFixtureIdle(); });

  afterAll(async () => {
    gate.endSettleHold();
    // Fail closed: nothing destructive (env, rows, files, the export directory) runs while a sweep is unsettled.
    await cleanupFixtureOrRefuse(async () => {
      gate.reset();
      await destroyOwnedFixture({
        userIds, householdIds, scratchDir: scratch,
        restoreExportDir: () => { restoreEnvExportDir(originalDir); },
      });
    }, RECOVERY_DEADLINE_MS);
  });

  it("makes the sweep decide under the export row's lock, so a publication in flight is never raced", async () => {
    const custody = newCustody();
    const tracked = trackedAcquire();
    const { id, fresh, summary } = await runPublicationOverlap({ ...scenarioOptions(custody), acquire: tracked.acquire });

    // The sweep settled cleanly, and the bytes on disk are the replacement's, matching the committed checksum.
    expect(summary.failed).toBe(0);
    const row = await readRow(id);
    expect(row.status).toBe("ready");
    const onDisk = await fs.readFile(finalPath(id));
    expect(sha256(onDisk)).toBe((row.parameters as { sha256: string }).sha256);
    expect(onDisk).toEqual(fresh);
    // Both pooled clients were really destroyed (release(true)), not returned to the pool.
    expect(tracked.releases.map(spy => spy.mock.calls)).toEqual([[[true]], [[true]]]);
    // Custody is observable: both sessions were handed over, then destroyed by the cleanup, and the sweep drained.
    expect(custody.events).toEqual([
      "holder: session handed to the scenario",
      "probe: session handed to the scenario",
      "holder: session destroyed by scenario cleanup (release(true))",
      "probe: session destroyed by scenario cleanup (release(true))",
      "sweep: drained by scenario cleanup",
    ]);
  }, OVERLAP_TEST_TIMEOUT_MS);

  describe("session setup that fails starts no sweep and leaves no session behind", () => {
    const expectNothingStarted = async () => {
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(gate.listed).toEqual([]);
      expect(gate.isArmed()).toBe(false);
    };

    it("acquisition refused: fails fast with an acquisition diagnostic and owns no session", async () => {
      gate.listed.length = 0;
      const custody = newCustody();
      const startedAt = Date.now();

      const error = await runPublicationOverlap({
        ...scenarioOptions(custody), acquire: () => Promise.reject(new Error("connection refused (synthetic)")),
      }).then(() => undefined, (rejection: unknown) => rejection);

      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(error).toBeInstanceOf(SessionSetupError);
      expect(error).toMatchObject({ step: "acquisition", session: "holder" });
      expect((error as Error).message).toBe("acquisition of the holder session failed: connection refused (synthetic)");
      expect(custody.events).toEqual(["holder: acquisition failed; no session owned"]);
      await expectNothingStarted();
    }, OVERLAP_TEST_TIMEOUT_MS);

    it("initialization refused: a distinct diagnostic, and the acquired client is destroyed by acquireSession", async () => {
      gate.listed.length = 0;
      const custody = newCustody();
      const tracked = trackedAcquire();

      const error = await runPublicationOverlap({
        ...scenarioOptions(custody), acquire: tracked.acquire,
        initialize: () => Promise.reject(new Error("initialization refused (synthetic)")),
      }).then(() => undefined, (rejection: unknown) => rejection);

      expect(error).toBeInstanceOf(SessionSetupError);
      expect(error).toMatchObject({ step: "initialization", session: "holder" });
      expect((error as Error).message).toBe("initialization of the holder session failed: initialization refused (synthetic)");
      expect(custody.events).toEqual(["holder: initialization failed; session destroyed by acquireSession (release(true))"]);
      // Exactly one client was handed out and it was destroyed once, with release(true) (not returned to the pool).
      expect(tracked.releases).toHaveLength(1);
      expect(tracked.releases[0].mock.calls).toEqual([[true]]);
      await expectNothingStarted();
    }, OVERLAP_TEST_TIMEOUT_MS);

    it("initialization that never returns times out under the deadline and the client is still destroyed", async () => {
      gate.listed.length = 0;
      const custody = newCustody();
      const tracked = trackedAcquire();
      const startedAt = Date.now();

      const error = await runPublicationOverlap({
        ...scenarioOptions(custody), acquire: tracked.acquire, setupTimeoutMs: 300,
        initialize: () => new Promise<void>(() => undefined),
      }).then(() => undefined, (rejection: unknown) => rejection);

      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(error).toMatchObject({ step: "initialization", session: "holder" });
      expect((error as Error).message).toBe("initialization of the holder session failed: timed out initializing the session");
      expect(custody.events).toEqual(["holder: initialization failed; session destroyed by acquireSession (release(true))"]);
      expect(tracked.releases[0].mock.calls).toEqual([[true]]);
      await expectNothingStarted();
    }, OVERLAP_TEST_TIMEOUT_MS);

    it("a connection that arrives after the acquisition timeout is destroyed on arrival", async () => {
      gate.listed.length = 0;
      const custody = newCustody();
      const tracked = trackedAcquire();

      const error = await runPublicationOverlap({
        ...scenarioOptions(custody), setupTimeoutMs: 200,
        acquire: async () => { await new Promise(resolve => setTimeout(resolve, 600)); return tracked.acquire(); },
      }).then(() => undefined, (rejection: unknown) => rejection);
      expect(error).toMatchObject({ step: "acquisition", session: "holder" });
      expect((error as Error).message).toBe("acquisition of the holder session failed: timed out waiting for a connection");

      await vi.waitFor(() => expect(tracked.releases).toHaveLength(1), { timeout: 3_000 });
      expect(tracked.releases[0].mock.calls).toEqual([[true]]);
      expect(custody.events).toEqual([
        "holder: acquisition failed; no session owned",
        "holder: late connection destroyed by acquireSession (release(true))",
      ]);
      await expectNothingStarted();
    }, OVERLAP_TEST_TIMEOUT_MS);
  });

  it("disarms a gate whose sweep never reached it, so the stale arming cannot stop a later sweep", async () => {
    gate.arm();
    gate.release();
    expect(gate.isArmed()).toBe(false);
    // A listing after release passes straight through instead of entering the stale gate.
    await withTimeout(gate.pass(), 500, "a released gate still stopped a later listing");
    expect(gate.isArmed()).toBe(false);
  });

  it("keeps the scenario's error AND the drain failure, shares one cleanup deadline, and refuses reuse while a sweep is unsettled", async () => {
    const RESERVE_MS = 1_000;
    gate.holdListing(); // the sweep lists, then never returns: it cannot be drained
    gate.holdSettle(); // and once released it stays unsettled until the test lets it finish
    const custody = newCustody();
    let isFirst = true;
    try {
      const error = await runPublicationOverlap({
        ...scenarioOptions(custody), waitCapMs: 300, cleanupReserveMs: RESERVE_MS,
        // The holder's rollback never returns either, so it uses the whole shared reserve on its own.
        acquire: async () => {
          const client = await pool.connect();
          if (isFirst) {
            isFirst = false;
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            client.query = ((...args: unknown[]) => (args[0] === "ROLLBACK" ? new Promise<never>(() => undefined) : query(...args))) as typeof client.query;
          }
          return client;
        },
      }).then(() => undefined, (rejection: unknown) => rejection);

      expect(error).toBeInstanceOf(AggregateError);
      const [primary, drain] = (error as AggregateError).errors as Error[];
      expect(primary.message).toBe("the sweep never listed");
      expect(drain.message).toBe("the sweep was still running when the cleanup deadline ended");
      expect(custody.events).toEqual(expect.arrayContaining([
        expect.stringContaining("holder: rollback failed (the lock holder could not roll back in time)"),
        "holder: session destroyed by scenario cleanup (release(true))",
        "probe: session destroyed by scenario cleanup (release(true))",
        "sweep: STILL RUNNING after the cleanup deadline; the fixture is closed until it settles",
      ]));
      // One deadline for rollback AND drain: the cleanup took about one reserve, not one per step.
      expect(custody.cleanupMs).toBeLessThanOrEqual(RESERVE_MS + CLEANUP_SLACK_MS);

      // The ACTUAL pending sweep is held at suite scope, not a flag.
      const stuck = unsettledSweep;
      expect(stuck).toBeDefined();
      expect(stuck!.hasSettled).toBe(false);
      // Closed: scenarios, other fixture consumers and the destructive cleanup all refuse, and nothing destructive ran.
      await expect(runPublicationOverlap()).rejects.toThrow("refusing to reuse the fixture");
      expect(() => assertFixtureIdle()).toThrow("refusing to reuse the fixture");
      const destroy = vi.fn(async () => undefined);
      await expect(cleanupFixtureOrRefuse(destroy, 200)).rejects.toThrow("the undrained sweep did not settle by the recovery deadline");
      expect(destroy).not.toHaveBeenCalled();
      // A recovery whose deadline fails stays closed: the record is kept and the fixture still refuses.
      expect(unsettledSweep).toBe(stuck);
      expect(() => assertFixtureIdle()).toThrow("refusing to reuse the fixture");

      // Recovery awaits that exact promise. The sweep is still stalled, so recovery must still be pending long
      // after a sleep-based recovery would have given up waiting, and the fixture must still be closed.
      let isRecovered = false;
      const recovering = recoverUnsettledSweep(RECOVERY_DEADLINE_MS).then(() => { isRecovered = true; });
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(isRecovered).toBe(false);
      expect(stuck!.hasSettled).toBe(false);
      expect(() => assertFixtureIdle()).toThrow("refusing to reuse the fixture");

      gate.endSettleHold();
      await recovering;
      // Only now has the exact sweep settled, and only now does the fixture open and the cleanup run.
      expect(stuck!.hasSettled).toBe(true);
      expect(unsettledSweep).toBeUndefined();
      expect(() => assertFixtureIdle()).not.toThrow();
      await cleanupFixtureOrRefuse(destroy, 200);
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      // Never leave a hold in place for the next test; if the sweep is still unsettled the fixture stays closed.
      gate.endSettleHold();
      // A failed recovery keeps the fixture closed (afterAll refuses too); it must not mask this test's own failure.
      await recoverUnsettledSweep(RECOVERY_DEADLINE_MS).catch(() => undefined);
    }
  }, OVERLAP_TEST_TIMEOUT_MS);

  it("cleanup removes only the owned scratch root and never resolves the original export root", async () => {
    const sentinelRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-retention-sentinel-"));
    const ownedScratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-retention-owned-"));
    const suiteRoot = process.env.PERSONAL_EXPORT_DIR;
    const sharedId = randomUUID();
    const sentinelFile = path.join(sentinelRoot, `${sharedId}.zip`);
    const ownedFile = path.join(ownedScratch, `${sharedId}.zip`);
    try {
      // The same export id exists in the original (sentinel) root and in the owned root.
      await fs.writeFile(sentinelFile, "bytes of someone else's export in the original root");
      await fs.writeFile(ownedFile, "bytes the fixture owns");
      process.env.PERSONAL_EXPORT_DIR = ownedScratch;
      let envDuringRestore: string | undefined;

      await destroyOwnedFixture({
        userIds: [], householdIds: [], scratchDir: ownedScratch,
        restoreExportDir: () => { envDuringRestore = process.env.PERSONAL_EXPORT_DIR; restoreEnvExportDir(sentinelRoot); },
      });

      expect(await exists(sentinelFile)).toBe(true);
      expect(await exists(ownedFile)).toBe(false);
      expect(await exists(ownedScratch)).toBe(false);
      // The owned root was still the export root when the restore ran, i.e. after every cleanup step.
      expect(envDuringRestore).toBe(ownedScratch);
      expect(process.env.PERSONAL_EXPORT_DIR).toBe(sentinelRoot);
    } finally {
      process.env.PERSONAL_EXPORT_DIR = suiteRoot;
      await fs.rm(sentinelRoot, { recursive: true, force: true });
      await fs.rm(ownedScratch, { recursive: true, force: true });
    }
  });

  it("restores the export root even when a cleanup step fails", async () => {
    const ownedScratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-retention-owned-"));
    const suiteRoot = process.env.PERSONAL_EXPORT_DIR;
    let isRestored = false;
    try {
      await expect(destroyOwnedFixture({
        userIds: ["not-a-uuid"], householdIds: [], scratchDir: ownedScratch,
        restoreExportDir: () => { isRestored = true; },
      })).rejects.toThrow();
      expect(isRestored).toBe(true);
    } finally {
      process.env.PERSONAL_EXPORT_DIR = suiteRoot;
      await fs.rm(ownedScratch, { recursive: true, force: true });
    }
  });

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
