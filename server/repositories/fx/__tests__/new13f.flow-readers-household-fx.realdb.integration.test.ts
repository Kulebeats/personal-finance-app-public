/**
 * NEW-13 follow-up (R12.1): merchant activity, the scheduled recap digest and
 * Thandi's flow tools value a flow at the trusted dated rate: the household's
 * own eligible override first, else an in-date provider observation, never a
 * legacy carry-forward and never another household's override. The readers
 * run unmocked against real PostgreSQL; the digest read keeps its final grant.
 *
 * Synthetic matrix (Codex receipt 2026-12-07T14:15Z): USD 10 expense, provider
 * 20 on DAY, household A override 25 for OVERRIDE_START..OVERRIDE_END.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import {
  accounts, auditLogs, fxRates, householdFxRateOverrides, householdMembers, households, merchants, providerFxQuotes,
  transactions, userNotificationPreferences, users,
} from "@shared/schema";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { db, pool } from "../../../db";
import type { HouseholdContext } from "../../../middleware/householdGuard";
import { providerFlowObservation } from "../../../testing/fixtures/provider-flow-observation";
import {
  getMerchantAnalytics, listMerchantTransactions,
} from "../../../modules/merchants/merchants.activity.service";
import { readDigestRelease } from "../../../modules/weekly-recap/digest-release";
import { readCategorySpending } from "../../../modules/ai/ai.flow-analytics";
import { createTransactionSchema } from "../../../modules/transactions/transactions.validation";
import { transactionService } from "../../../services/transaction/service";
import { CalculationError } from "../../../core/calculations/errors";
import { Money } from "../../../core/money";

const OVERRIDE_START = "2024-03-11";
const DAY = "2024-03-12"; // the only provider observation
const OVERRIDE_END = "2024-03-13"; // inclusive: the override alone prices it
const DAY_AFTER = "2024-03-14"; // no source at all
const WEEK = { from: "2024-03-11", to: "2024-03-17" };
const quoteId = randomUUID();
const legacyIds = [randomUUID(), randomUUID()];

type Fixture = { actor: HouseholdContext; email: string; account: string; merchant: string };
const fixtures: Fixture[] = [];
const [ownHousehold, otherHousehold] = [0, 1];

/** Registers the fixture's identities for cleanup before its first write, so a partial seed is still removed. */
async function seedHousehold(index: number): Promise<void> {
  const householdId = randomUUID(), userId = randomUUID(), account = randomUUID(), merchant = randomUUID();
  const email = `new13f-reader-${userId}@example.invalid`;
  fixtures.push({ actor: { householdId, userId, role: "owner" }, email, account, merchant });
  await db.insert(households).values({ id: householdId, name: `NEW13F readers ${index}`, currency: "ZMW", aiConsentGiven: true });
  await db.insert(users).values({ id: userId, email, username: `new13f-reader-${userId}`, passwordHash: "!synthetic-not-a-login!", emailVerified: true });
  await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
  await db.insert(userNotificationPreferences).values({ userId, notificationType: "weekly_recap", emailEnabled: true });
  await db.insert(accounts).values({ id: account, householdId, name: "NEW13F dollars", type: "checking", currency: "USD",
    initialBalance: "1000.00", balance: "1000.00", isPrivate: false, ownerUserId: userId });
  await db.insert(merchants).values({ id: merchant, householdId, name: "NEW13F merchant" });
}

async function spend(fixture: Fixture, date: string) {
  await db.insert(transactions).values({ householdId: fixture.actor.householdId, accountId: fixture.account,
    ownerUserId: fixture.actor.userId, merchantId: fixture.merchant, date, name: "NEW13F spend", amount: "10.00",
    currency: "USD", type: "expense", isPrivate: false });
}

const readers = {
  merchant: async (fixture: Fixture) =>
    (await getMerchantAnalytics(fixture.actor, fixture.merchant, { groupBy: "month" })).totalSpent.amount,
  digest: async (fixture: Fixture) => {
    const release = await readDigestRelease(fixture.actor, fixture.email, WEEK.from, WEEK.to, "ZMW",
      { includeRecurring: false, bills: WEEK });
    if (release.outcome !== "ready") throw new Error(`digest grant refused: ${release.outcome}`);
    return release.data.spending.totalMoney?.amount;
  },
  thandi: async (fixture: Fixture) => {
    const [row] = await readCategorySpending({ ...fixture.actor, currency: "ZMW", actor: fixture.actor }, WEEK);
    return row.amount === null ? null : row.amount.toString();
  },
};
type Reader = keyof typeof readers;

/**
 * Lock-held scenarios, in the custody pattern of the AH-08 export-retention race
 * test. A scenario claims the fixture synchronously, before its first await, and
 * runs its setup, its callback and its cleanup inside ONE deadline. Each session
 * is acquired and initialized under that deadline (a late one is destroyed on
 * arrival) with a statement_timeout, and every blocker, probe, writer and reader
 * step is also raced client-side. On every exit both sessions are destroyed with
 * release(true). Every writer and reader the scenario starts, and the callback
 * itself, is registered; while any of them could still act, the fixture stays
 * closed: every later scenario, every later test and the destructive teardown
 * refuse until that work has settled.
 */
const SETUP_MS = 5_000, LOCK_WAIT_MS = 2_000, STATEMENT_MS = 3_000, WAITERS_MS = 5_000;
const FIXTURE_MS = 20_000, CLEANUP_RESERVE_MS = 8_000, RECOVERY_MS = 8_000;
const SCENARIO_MS = 30_000; // the Vitest timeout of a lock-held test: above FIXTURE_MS
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Subscribe to `work` exactly once and return that one native promise. A Drizzle
 * query builder is a lazy thenable: every `then` executes the query again, so a
 * helper that both registered and raced the builder would send it twice. Every
 * fixture helper converts here, at entry, and touches only the result.
 */
function once<T>(work: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => { work.then(resolve, reject); });
}

/** Reject after `ms` with `message`; the timer is always cleared, so a won race leaves nothing running. */
async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), Math.max(ms, 1)); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Everything a scenario started that could still act: its callback, writers and readers. */
type Custody = { started: Array<Promise<unknown>> };

/**
 * Scenarios whose work may still act. A scenario joins before its first await
 * and leaves only once everything it started has settled; work that arrives
 * after its cleanup makes it join again. While any is here, the fixture is closed.
 */
const occupants = new Set<Custody>();

function assertFixtureIdle(): void {
  if (occupants.size > 0) throw new Error("refusing to reuse the fixture: a lock-held scenario is active or left work running");
}

/** Settle every started promise, including any the still-running work registers meanwhile. */
async function settleAll(custody: Custody): Promise<void> {
  for (let seen = -1; seen !== custody.started.length;) {
    seen = custody.started.length;
    await Promise.allSettled(custody.started);
  }
}

/** Await every occupant's work under a deadline; only its settlement reopens the fixture. */
async function recoverFixture(deadlineMs: number): Promise<void> {
  const settleOccupants = async () => {
    while (occupants.size > 0) {
      for (const custody of [...occupants]) {
        await settleAll(custody);
        occupants.delete(custody);
      }
    }
  };
  await withTimeout(settleOccupants(), deadlineMs,
    "the lock-held scenario's work did not settle by the recovery deadline; the fixture stays closed");
}

/**
 * Run a lock-held test body, then its cleanup only once no work of any scenario
 * can still act (else the cleanup is refused, failing closed). Both failures are kept.
 */
async function thenCleanUpSettled(body: () => Promise<void>, cleanup: () => Promise<unknown>): Promise<void> {
  const errors: unknown[] = [];
  try { await body(); } catch (error) { errors.push(error); }
  try {
    await recoverFixture(RECOVERY_MS);
    await cleanup();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "the lock-held test failed and its cleanup was refused or failed");
}

/**
 * One statement against an absolute phase deadline (a timestamp): the time left
 * is read before the SQL is issued, and with none left the statement is refused
 * unsent. Otherwise it is capped at the lesser of STATEMENT_MS and the time left.
 */
async function statement<R extends QueryResultRow>(
  session: PoolClient, sql: string, params: unknown[], phaseEnd: number, what: string,
): Promise<QueryResult<R>> {
  const left = phaseEnd - Date.now();
  if (left <= 0) throw new Error(`${what}: refused unsent, its phase deadline has passed`);
  return withTimeout(session.query<R>(sql, params), Math.min(STATEMENT_MS, left), `${what} did not finish in time`);
}

/** A pooled session with a statement timeout; on any setup failure it is destroyed, never returned to the pool. */
async function acquireSession(phaseEnd: number): Promise<PoolClient> {
  // One absolute deadline for connecting and initializing together, inside the phase.
  const deadline = Math.min(Date.now() + SETUP_MS, phaseEnd);
  const left = () => deadline - Date.now();
  if (left() <= 0) throw new Error("no setup time left; no connection requested");
  const pending = pool.connect();
  let session: PoolClient;
  try {
    session = await withTimeout(pending, left(), "timed out waiting for a connection");
  } catch (error) {
    void pending.then(late => late.release(true), () => undefined);
    throw error;
  }
  // The time left is read before any SQL: a connect that used it up gets the session destroyed, no SET issued.
  try {
    await statement(session, `SET statement_timeout = ${STATEMENT_MS}`, [], deadline, "initializing the session");
  } catch (error) {
    session.release(true);
    throw error;
  }
  return session;
}

/** The relations other sessions wait on behind `pid`, once `count` are queued; each probe is capped. */
async function waitersOn(probe: PoolClient, pid: number, count: number, phaseEnd: number): Promise<string[]> {
  const deadline = Math.min(Date.now() + WAITERS_MS, phaseEnd);
  let waiting: string[] = [];
  while (waiting.length < count && Date.now() < deadline) {
    const { rows } = await statement<{ relation: string }>(probe,
      `SELECT l.relation::regclass::text AS relation FROM pg_locks l
       WHERE NOT l.granted AND $1 = ANY(pg_blocking_pids(l.pid))`, [pid], deadline, "the lock-waiter probe");
    waiting = rows.map(row => row.relation);
    if (waiting.length < count) await new Promise(resolve => setTimeout(resolve, 20));
  }
  return waiting;
}

type HeldLock = {
  pid: number;
  /** The relations sessions queue on behind the blocker, once `count` wait (bounded). */
  waiters: (count: number) => Promise<string[]>;
  /** Commits the blocker (capped), letting waiting readers through. */
  release: () => Promise<void>;
  /**
   * Admits, then starts a reader: `start` is called only once the scenario has not
   * ended and has time left, and its result is registered from its start, so an
   * early rejection is never unhandled and the fixture waits for it. Refused, it is
   * never called and the result is a failure.
   */
  track: <T>(start: () => PromiseLike<T>) => Promise<Settled<T>>;
  /** A tracked reader's value, awaited within the scenario deadline. */
  valueOf: <T>(settled: Promise<Settled<T>>) => Promise<T>;
  /** Admits, then starts a writer or other step (as track) and awaits it within the scenario deadline. */
  act: <T>(start: () => PromiseLike<T>, what: string) => Promise<T>;
};

type HeldLockBudget = { fixtureMs: number; cleanupReserveMs: number };

/**
 * Holds `table` ACCESS EXCLUSIVE on a dedicated session while `scenario` runs.
 * On every exit: roll back if still holding (capped), destroy both sessions with
 * release(true), which ends the lock even when the rollback failed, then wait
 * for everything the scenario started within what is left of the deadline.
 * Work still running then keeps the fixture closed. Every failure is reported;
 * several at once as an AggregateError.
 */
async function withHeldLock(
  table: "categories" | "grz_tbills", scenario: (held: HeldLock) => Promise<void>,
  budget: HeldLockBudget = { fixtureMs: FIXTURE_MS, cleanupReserveMs: CLEANUP_RESERVE_MS },
): Promise<void> {
  assertFixtureIdle();
  const custody: Custody = { started: [] };
  occupants.add(custody); // claimed before any await
  // The gate: once the scenario has ended, its callback may start nothing more.
  let hasEnded = false;
  const ended = (what: string) => new Error(`${what}: the lock-held scenario has ended; no new work may start in it`);
  const deadline = Date.now() + budget.fixtureMs;
  const remaining = () => Math.max(deadline - Date.now(), 1);
  const scenarioLeft = () => deadline - budget.cleanupReserveMs - Date.now();
  const scenarioRemaining = () => Math.max(scenarioLeft(), 1);
  /** Admission, checked before any work starts: nothing new once the scenario has ended or its time is used up. */
  const refusal = (what: string): Error | undefined => {
    if (hasEnded) return ended(what);
    if (scenarioLeft() <= 0) return new Error(`${what}: the scenario deadline is used up; no new work may start`);
    return undefined;
  };
  /** Start admitted work exactly once, as one native promise (a synchronous throw becomes its rejection). */
  const begin = <T>(start: () => PromiseLike<T>): Promise<T> => {
    try {
      return once(start());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  // Absolute phase ends: setup and the scenario share scenarioEnd; the rollback keeps the reserve up to `deadline`.
  const scenarioEnd = deadline - budget.cleanupReserveMs;
  const capped = (session: PoolClient, sql: string, what: string, phaseEnd = scenarioEnd) =>
    statement(session, sql, [], phaseEnd, what);
  const track = <T>(start: () => PromiseLike<T>): Promise<Settled<T>> => {
    const refused = refusal("track");
    if (refused) return Promise.resolve({ ok: false, error: refused }); // never started
    const settled = begin(start).then((value): Settled<T> => ({ ok: true, value }), (error: unknown): Settled<T> => ({ ok: false, error }));
    custody.started.push(settled);
    return settled;
  };
  const errors: unknown[] = [];
  let blocker: PoolClient | undefined, probe: PoolClient | undefined;
  let isHolding = false;
  try {
    const holder = blocker = await acquireSession(scenarioEnd);
    const prober = probe = await acquireSession(scenarioEnd);
    await capped(holder, "BEGIN", "BEGIN");
    isHolding = true;
    await capped(holder, `SET LOCAL lock_timeout = '${LOCK_WAIT_MS}ms'`, "SET LOCAL lock_timeout");
    await capped(holder, `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`, `LOCK TABLE ${table}`);
    const { rows: [{ pid }] } = await statement<{ pid: number }>(holder, "SELECT pg_backend_pid() AS pid", [], scenarioEnd, "the blocker's pid read");
    const held: HeldLock = {
      pid, track,
      waiters: async count => {
        if (hasEnded) throw ended("waiters");
        return waitersOn(prober, pid, count, scenarioEnd);
      },
      release: async () => {
        if (hasEnded) throw ended("release");
        await capped(holder, "COMMIT", "the blocker's COMMIT");
        isHolding = false;
      },
      valueOf: async settled => {
        if (hasEnded) throw ended("valueOf");
        const result = await withTimeout(settled, scenarioRemaining(), "a tracked reader did not settle within the scenario deadline");
        if (!result.ok) throw result.error;
        return result.value;
      },
      act: (start, what) => {
        const refused = refusal(what);
        if (refused) return Promise.reject(refused); // never started
        const started = begin(start);
        custody.started.push(started.catch(() => undefined));
        return withTimeout(started, scenarioRemaining(), `${what} did not finish within the scenario deadline`);
      },
    };
    if (scenarioLeft() <= 0) throw new Error("setup used up the scenario phase; the callback is not started");
    const run = Promise.resolve().then(() => scenario(held));
    custody.started.push(run.catch(() => undefined));
    await withTimeout(run, scenarioRemaining(), "the lock-held scenario did not finish within its deadline");
  } catch (error) {
    errors.push(error);
  }
  hasEnded = true;
  if (blocker && isHolding) {
    try { await capped(blocker, "ROLLBACK", "the blocker's ROLLBACK", deadline); } catch (error) { errors.push(error); }
  }
  blocker?.release(true);
  probe?.release(true);
  try {
    await withTimeout(settleAll(custody), remaining(), "work the scenario started was still running at the deadline; the fixture is closed");
    occupants.delete(custody);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "the lock-held scenario and its cleanup both failed");
}

/** A lazy query that counts executions: like Drizzle's QueryPromise, every then runs it and catch goes through then. */
type LazyQuery = PromiseLike<string> & { catch: (onrejected: (reason: unknown) => unknown) => PromiseLike<unknown> };
function lazyQuery(value: string): { query: LazyQuery; runs: () => number } {
  let runs = 0;
  const query: LazyQuery = {
    then(onfulfilled, onrejected) {
      runs += 1;
      return Promise.resolve(value).then(onfulfilled, onrejected);
    },
    catch(onrejected) {
      return query.then(undefined, onrejected);
    },
  };
  return { query, runs: () => runs };
}

/** Merchant and digest refuse a missing rate outright; Thandi withholds the figure. */
async function expectMissing(reader: Reader, fixture: Fixture) {
  if (reader === "thandi") {
    expect(await readers.thandi(fixture)).toBeNull();
    return;
  }
  await expect(readers[reader](fixture)).rejects.toMatchObject({ code: "MISSING_FX_RATE" });
}

describe("NEW-13 flow readers prefer the household's own dated override", () => {
  beforeAll(async () => {
    const foreign = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
      eq(providerFxQuotes.fromCurrency, "USD"), eq(providerFxQuotes.toCurrency, "ZMW"),
      lte(providerFxQuotes.effectiveDate, DAY_AFTER), gte(providerFxQuotes.validThrough, OVERRIDE_START),
    ));
    expect(foreign).toEqual([]);
    await seedHousehold(0);
    await seedHousehold(1);
    await db.insert(providerFxQuotes).values(providerFlowObservation({ id: quoteId, fromCurrency: "USD", rate: "20", effectiveDate: DAY }));
    // Legacy mirror rows that a carry-forward would pick up; none may be used.
    await db.insert(fxRates).values(legacyIds.map((id, index) => ({
      id, fromCurrency: "USD", toCurrency: "ZMW", rate: "99", date: index === 0 ? OVERRIDE_START : OVERRIDE_END, source: "manual",
    })));
    const own = fixtures[ownHousehold].actor;
    await db.insert(householdFxRateOverrides).values({ householdId: own.householdId, actorUserId: own.userId,
      fromCurrency: "USD", toCurrency: "ZMW", effectiveDate: OVERRIDE_START, validThrough: OVERRIDE_END, rate: "25" });
  }, 30_000);
  beforeEach(async () => {
    assertFixtureIdle();
    await db.delete(transactions).where(inArray(transactions.householdId, fixtures.map(f => f.actor.householdId)));
  });
  afterAll(async () => {
    // Fail closed: no destructive teardown while work a scenario started may still act.
    await recoverFixture(RECOVERY_MS);
    const householdIds = fixtures.map(f => f.actor.householdId), userIds = fixtures.map(f => f.actor.userId);
    if (householdIds.length) {
      await db.delete(transactions).where(inArray(transactions.householdId, householdIds));
      await db.delete(auditLogs).where(inArray(auditLogs.householdId, householdIds));
      await db.delete(merchants).where(inArray(merchants.householdId, householdIds));
      await db.delete(accounts).where(inArray(accounts.householdId, householdIds));
      await db.delete(householdFxRateOverrides).where(inArray(householdFxRateOverrides.householdId, householdIds));
      await db.delete(householdMembers).where(inArray(householdMembers.householdId, householdIds));
      await db.delete(households).where(inArray(households.id, householdIds));
      await db.delete(userNotificationPreferences).where(inArray(userNotificationPreferences.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
    }
    await db.delete(providerFxQuotes).where(eq(providerFxQuotes.id, quoteId));
    await db.delete(fxRates).where(inArray(fxRates.id, legacyIds));
  });

  describe.each(Object.keys(readers) as Reader[])("%s", reader => {
    it("values a flow at the household's override over the provider observation", async () => {
      await spend(fixtures[ownHousehold], DAY);
      expect(await readers[reader](fixtures[ownHousehold])).toBe("250.00");
    });

    it("never lends one household's override to another, which falls back to the provider", async () => {
      await spend(fixtures[ownHousehold], DAY);
      await spend(fixtures[otherHousehold], DAY);
      expect(await readers[reader](fixtures[otherHousehold])).toBe("200.00");
      await db.delete(transactions).where(eq(transactions.householdId, fixtures[ownHousehold].actor.householdId));
      await spend(fixtures[otherHousehold], OVERRIDE_END);
      await expectMissing(reader, fixtures[otherHousehold]);
    });

    it("uses the override alone through its last valid day", async () => {
      await spend(fixtures[ownHousehold], OVERRIDE_END);
      expect(await readers[reader](fixtures[ownHousehold])).toBe("250.00");
    });

    it("refuses the day after the override when no source covers it, ignoring the legacy mirror", async () => {
      await spend(fixtures[ownHousehold], DAY_AFTER);
      await expectMissing(reader, fixtures[ownHousehold]);
    });
  });

  it("thandi ignores an override recorded after its read began; a reader without that cutoff uses it", async () => {
    // Storage stamps recorded_at itself (clock_timestamp()), so "recorded after the
    // read began" must really happen: Thandi's statement starts, waits on a lock,
    // and the override commits meanwhile.
    const other = fixtures[otherHousehold];
    await spend(other, DAY_AFTER);
    let lateId: string | undefined;
    await thenCleanUpSettled(async () => {
      // Thandi's category read joins categories; the override insert does not touch it.
      await withHeldLock("categories", async ({ waiters, release, track, valueOf, act }) => {
        const pending = track(() => readers.thandi(other));
        // A plain statement blocked the same way, to show the late row is visible to it.
        const witness = track(() => pool.query<{ seen: number }>(
          `SELECT (SELECT count(*)::int FROM household_fx_rate_overrides
             WHERE household_id = $1 AND effective_date = $2) AS seen,
             (SELECT count(*) FROM categories WHERE false) AS lock_probe`,
          [other.actor.householdId, DAY_AFTER]).then(result => result.rows[0]?.seen ?? -1));
        // Both statements are queued behind the blocker, on categories alone (order-free).
        const waiting = await waiters(2);
        expect(waiting.length).toBeGreaterThanOrEqual(2);
        expect([...new Set(waiting)]).toEqual(["categories"]);
        const [late] = await act(() => db.insert(householdFxRateOverrides).values({
          householdId: other.actor.householdId, actorUserId: other.actor.userId, fromCurrency: "USD", toCurrency: "ZMW",
          effectiveDate: DAY_AFTER, validThrough: DAY_AFTER, rate: "30",
        }).returning({ id: householdFxRateOverrides.id }), "the late override insert");
        lateId = late.id;
        await release();
        // Visible to the waiting statement's snapshot, but recorded after its transaction began.
        expect(await valueOf(witness)).toBe(1);
        expect(await valueOf(pending)).toBeNull();
      });
      expect(await readers.merchant(other)).toBe("300.00");
      // Control: a Thandi read that begins after the recording uses it.
      expect(await readers.thandi(other)).toBe("300.00");
    }, async () => {
      // Only after every operation of the scenario has settled; a late insert still in flight is removed by household in afterAll.
      if (lateId) await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.id, lateId));
    });
  }, SCENARIO_MS);

  it("merchant list checks rates and reads rows in one snapshot, so a late unpriced row stays out", async () => {
    const own = fixtures[ownHousehold];
    await spend(own, DAY);
    // The page reads the T-bill description after checking the eligible merchant rows' FX.
    await withHeldLock("grz_tbills", async ({ waiters, release, track, valueOf, act }) => {
      const pending = track(() => listMerchantTransactions(own.actor, own.merchant, { limit: 50, offset: 0 }));
      const waiting = await waiters(1);
      expect(waiting.length).toBeGreaterThanOrEqual(1);
      expect([...new Set(waiting)]).toEqual(["grz_tbills"]);
      // The production writer (the create route's validation schema and the transaction service,
      // called directly rather than over HTTP) commits an unpriced, posted row meanwhile.
      const balanceOf = async () => (await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, own.account)))[0].balance;
      const fundedBefore = await act(balanceOf, "the balance read before the late write");
      let committed: (id: string) => void = () => undefined;
      const lateId = new Promise<string>(resolve => { committed = resolve; });
      // Once committed, the call goes on to match recurring rules. That read checks T-bill custody
      // (FIN-01), so it waits on this lock too and the call returns only after the release.
      const late = track(() => transactionService.createTransaction(createTransactionSchema.parse({
        accountId: own.account, merchantId: own.merchant, type: "expense", date: DAY_AFTER, name: "NEW13F late spend",
        amount: { amount: "10.00", currency: "USD" },
      }), own.actor.householdId, own.actor.userId, undefined, undefined, { onCommitted: ({ id }) => committed(id) }));
      const savedId = await act(() => Promise.race([lateId, valueOf(late).then(({ transaction }) => transaction.id)]), "the late transaction write");
      const [lateRow] = await act(() => db.select().from(transactions).where(eq(transactions.id, savedId)), "the late row read");
      expect(lateRow).toMatchObject({ date: DAY_AFTER, currency: "USD", postingMode: "posted" });
      expect(new Money(lateRow.postedBalanceDelta!).equals(new Money("-10.00"))).toBe(true);
      const fundedAfter = await act(balanceOf, "the balance read after the late write");
      expect(new Money(fundedAfter).equals(new Money(fundedBefore).subtract(new Money("10.00")))).toBe(true);
      await release();
      const page = await valueOf(pending);
      expect(page.pagination.count).toBe(1);
      expect(page.transactions.map(row => [row.date, row.amount])).toEqual([[DAY, { amount: "250.00", currency: "ZMW" }]]);
      expect((await valueOf(late)).transaction.id).toBe(savedId);
    });
    const refused = await listMerchantTransactions(own.actor, own.merchant, { limit: 50, offset: 0 }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CalculationError);
    expect(refused).toMatchObject({ code: "MISSING_FX_RATE", context: { from: "USD", to: "ZMW", date: DAY_AFTER } });
  }, SCENARIO_MS);

  it("act and track run a lazy thenable (as a Drizzle builder is) exactly once", async () => {
    const acted = lazyQuery("acted"), tracked = lazyQuery("tracked");
    await withHeldLock("categories", async ({ release, act, track, valueOf }) => {
      expect(await act(() => acted.query, "the counted write")).toBe("acted");
      expect(await valueOf(track(() => tracked.query))).toBe("tracked");
      await release();
    });
    // After the scenario's cleanup has drained everything it registered.
    expect([acted.runs(), tracked.runs()]).toEqual([1, 1]);
  }, SCENARIO_MS);

  it("a setup step refuses unsent once its phase deadline has passed; a used-up phase starts no session", async () => {
    let sent = 0;
    const session = { query: () => { sent += 1; return Promise.resolve({ rows: [] }); } } as unknown as PoolClient;
    await expect(statement(session, "BEGIN", [], Date.now() - 1, "BEGIN")).rejects.toThrow("refused unsent");
    expect(sent).toBe(0);
    let entered = false;
    const outcome = await withHeldLock("categories", async () => { entered = true; }, { fixtureMs: 200, cleanupReserveMs: 200 })
      .then(() => undefined, (error: unknown) => error);
    expect(String(outcome)).toContain("no setup time left");
    expect(entered).toBe(false);
    expect(() => assertFixtureIdle()).not.toThrow(); // nothing was started, so nothing holds the fixture
  }, SCENARIO_MS);

  it.each([
    ["registered after the callback returns", false],
    ["awaited inside the callback, so the callback itself stalls", true],
  ])("the lock fixture fails closed on a stalled reader %s: sessions destroyed, closed until all of it settles", async (_label, stallsCallback) => {
    const gate = <T>() => {
      let open: (value: T) => void = () => undefined;
      const opened = new Promise<T>(resolve => { open = resolve; });
      return { opened, open };
    };
    const reader = gate<string>(); // first gate: the tracked reader
    const arrived = gate<void>(); // the callback signals it got past the reader
    const second = gate<void>(); // second, independent gate the callback then waits on
    const late = lazyQuery("late");
    let lateFactoryCalls = 0;
    const lateStart = () => { lateFactoryCalls += 1; return late.query; };
    let lateAttempts: string[] = [];
    let blockerPid: number | undefined;
    const startedAt = Date.now();
    const outcome = await withHeldLock("categories", async ({ pid, release, track, act }) => {
      blockerPid = pid;
      const tracked = track(() => reader.opened);
      if (!stallsCallback) {
        await release();
        return;
      }
      await tracked; // no cap: only the fixture's deadline can end this callback
      arrived.open();
      await second.opened;
      // The scenario ended long ago: admission refuses both before starting anything.
      const acted = await act(lateStart, "a write after the end").then(() => "ran", (error: unknown) => String(error));
      const readLate = await track(lateStart);
      lateAttempts = [acted, readLate.ok ? "ran" : String(readLate.error)];
    }, { fixtureMs: 1_500, cleanupReserveMs: 500 }).then(() => undefined, (error: unknown) => error);
    // The whole scenario, its cleanup included, ended at its one deadline.
    expect(Date.now() - startedAt).toBeLessThan(1_500 + WAITERS_MS);
    const messages = outcome instanceof AggregateError
      ? outcome.errors.map((error: unknown) => String(error))
      : [String(outcome)];
    expect(messages.join("\n")).toContain("the fixture is closed");
    if (stallsCallback) expect(messages.join("\n")).toContain("did not finish within its deadline");
    expect(() => assertFixtureIdle()).toThrow("refusing to reuse the fixture");
    await expect(withHeldLock("categories", async () => undefined)).rejects.toThrow("refusing to reuse the fixture");
    await expect(recoverFixture(200)).rejects.toThrow("the fixture stays closed");
    // The blocker's session was destroyed, not returned to the pool: its backend exits (polled, bounded).
    let alive = -1;
    for (const until = Date.now() + WAITERS_MS; alive !== 0 && Date.now() < until;) {
      ({ rows: [{ alive }] } = await pool.query<{ alive: number }>(
        "SELECT count(*)::int AS alive FROM pg_stat_activity WHERE pid = $1", [blockerPid]));
      if (alive !== 0) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(alive).toBe(0);
    reader.open("drained");
    if (stallsCallback) {
      // The reader has settled and the callback has arrived at the second gate: still closed.
      await withTimeout(arrived.opened, WAITERS_MS, "the callback never reached its second gate");
      await expect(recoverFixture(200)).rejects.toThrow("the fixture stays closed");
      expect(() => assertFixtureIdle()).toThrow("refusing to reuse the fixture");
      second.open();
    }
    await recoverFixture(RECOVERY_MS);
    expect(() => assertFixtureIdle()).not.toThrow();
    if (stallsCallback) {
      expect(lateAttempts).toHaveLength(2);
      for (const attempt of lateAttempts) expect(attempt).toContain("the lock-held scenario has ended");
    }
    expect([lateFactoryCalls, late.runs()]).toEqual([0, 0]);
  }, SCENARIO_MS);
});
