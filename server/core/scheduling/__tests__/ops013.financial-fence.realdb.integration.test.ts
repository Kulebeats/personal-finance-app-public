/**
 * OPS-013 financial write fencing against real Postgres.
 *
 * Scope of the claim, and no more: a scheduled run that was superseded by a
 * newer run of the SAME period, or that lost its lease, cannot commit the
 * recurring-materialization ledger write. Occurrence idempotency (the rule row
 * lock and the deterministic transaction key) still carries every other case,
 * and a later different-period run is not fenced here.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, categories, categoryGroups, households, jobs, recurringTransactionHistory,
  recurringTransactionLinks, recurringTransactions, transactions, users,
} from "@shared/schema";
import { db } from "../../../db";
import { createTestHousehold, createTestUser } from "../../../__tests__/fixtures";
import { DENOMINATION_ACTION, recordRecurringDenomination } from "../../../services/recurring/RecurringDenomination";
import { recurringService } from "../../../services/RecurringService";
import { SCHEDULED_RUN_PREFIX } from "../jobJournal";
import {
  defaultJobRunDependencies, runScheduledJob, type JobRunDependencies, type ScheduledJobDefinition,
} from "../scheduledJob";

const tag = randomUUID().slice(0, 8);
const LOCK_KEY_BASE = 1_800_000_000 + Number.parseInt(tag.slice(0, 4), 16) * 10;
const SLOT = new Date("2026-11-17T01:00:00.000Z");
const DUE_DATE = "2024-02-01";
const RULE_AMOUNT = "100.00";
const OPENING_BALANCE = "5000.00";
const OPENING_MINUS_RULE = "4900.00";

const deferred = () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { gate, release };
};

/** One household with one due rule, so no test sees another's ledger. */
async function seedFixture(label: string) {
  const user = createTestUser({ email: `ops013-${label}-${tag}@example.invalid`, username: `ops013-${label}-${tag}` });
  const household = createTestHousehold(user.id, { name: `ops013-${label}-${tag}` });
  const householdId = household.id;
  await db.insert(households).values({ id: household.id, name: household.name, currency: household.currency });
  await db.insert(users).values({
    id: user.id, email: user.email, username: user.username, passwordHash: user.passwordHash,
    fullName: user.fullName, emailVerified: user.emailVerified, mfaEnabled: user.mfaEnabled,
    failedLoginAttempts: user.failedLoginAttempts, lockedUntil: user.lockedUntil,
  });
  const accountId = randomUUID();
  await db.insert(accounts).values({
    id: accountId, householdId, name: "fence-checking", type: "checking", balance: OPENING_BALANCE, currency: "ZMW",
  });
  const groupId = randomUUID();
  await db.insert(categoryGroups).values({
    id: groupId, householdId, name: "fence-expenses", type: "expenses", isArchived: false, displayOrder: 0,
  });
  const categoryId = randomUUID();
  await db.insert(categories).values({
    id: categoryId, householdId, groupId, name: "fence-subs", isArchived: false, displayOrder: 0,
  });
  const ruleId = randomUUID();
  const [rule] = await db.insert(recurringTransactions).values({
    id: ruleId, householdId, accountId, categoryId, name: "fence-rule", amount: RULE_AMOUNT, type: "expense",
    frequency: "monthly", startDate: "2024-01-01", nextDueDate: DUE_DATE, isActive: true, isPaused: false,
  }).returning();
  await db.transaction((tx) => recordRecurringDenomination(tx, rule, "ZMW", user.id, "trusted_recovery"));

  const ledgerRows = () => db.select({ id: transactions.id, amount: transactions.amount }).from(transactions)
    .where(eq(transactions.recurringTransactionId, ruleId));
  const auditRows = () => db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.householdId, householdId));
  const balance = async () => (await db.select({ balance: accounts.balance }).from(accounts)
    .where(eq(accounts.id, accountId)))[0].balance;
  const rule$ = async () => (await db.select({ nextDueDate: recurringTransactions.nextDueDate, total: recurringTransactions.totalOccurrences })
    .from(recurringTransactions).where(eq(recurringTransactions.id, ruleId)))[0];
  // Every column of every history row, in a stable order, so an edit to a row shows as well as an added one.
  const history = () => db.select().from(recurringTransactionHistory)
    .where(eq(recurringTransactionHistory.recurringTransactionId, ruleId))
    .orderBy(recurringTransactionHistory.createdAt, recurringTransactionHistory.id);
  // Seeding the rule's denomination writes its own history row; that row is the baseline, not a run effect.
  const baselineHistory = await history();

  const cleanup = async () => {
    await db.delete(recurringTransactionHistory).where(eq(recurringTransactionHistory.recurringTransactionId, ruleId));
    await db.delete(recurringTransactionLinks).where(eq(recurringTransactionLinks.recurringTransactionId, ruleId));
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, householdId));
    await db.delete(categories).where(eq(categories.householdId, householdId));
    await db.delete(categoryGroups).where(eq(categoryGroups.householdId, householdId));
    await db.delete(accounts).where(eq(accounts.householdId, householdId));
    await db.delete(users).where(eq(users.id, user.id));
    await db.delete(households).where(eq(households.id, householdId));
  };
  return { householdId, ruleId, ledgerRows, auditRows, balance, rule: rule$, history, baselineHistory, cleanup };
}
type Fixture = Awaited<ReturnType<typeof seedFixture>>;

/** The seeded baseline is exactly the rule's one denomination receipt, so an empty or altered baseline cannot pass. */
function expectSeededBaseline(fixture: Fixture) {
  expect(fixture.baselineHistory, "seeded history baseline").toHaveLength(1);
  expect(fixture.baselineHistory[0]).toMatchObject({ recurringTransactionId: fixture.ruleId, action: DENOMINATION_ACTION });
}

/** The whole fixture is still as seeded: nothing was booked, advanced, audited or logged, and every history row is exactly its seeded self. */
async function expectUntouched(fixture: Fixture) {
  expect(await fixture.ledgerRows(), "ledger rows").toEqual([]);
  expect(await fixture.balance(), "account balance").toBe(OPENING_BALANCE);
  expect(await fixture.auditRows(), "audit rows").toEqual([]);
  expect(await fixture.rule(), "rule progression").toEqual({ nextDueDate: DUE_DATE, total: 0 });
  expect(await fixture.history(), "rule history").toEqual(fixture.baselineHistory);
}

/** A job that waits at `gate`, then materializes the household's due rule through the real service. */
const materializeAfter = (fixture: Fixture, name: string, lockKey: number, gate: Promise<void>): ScheduledJobDefinition => ({
  name, cron: "0 1 * * *", lockKey,
  run: async () => {
    await gate;
    const result = await recurringService.processRecurring(fixture.householdId, DUE_DATE);
    return { processed: result.created, failed: result.errors.length };
  },
});

// A runner whose period lock the other never saw taken: the lock is not honoured.
const unlocked: JobRunDependencies = {
  ...defaultJobRunDependencies,
  withLock: async (_request, work) => ({ acquired: true, result: await work({ isLost: () => false, onRenewed: () => undefined }) }),
};

describe("OPS-013 financial write fencing (real Postgres)", () => {
  it("lets a superseded late loser write nothing while the winner books the period's one ledger effect", async () => {
    const name = `test.ops013-fence-race-${tag}`;
    const journalName = `${SCHEDULED_RUN_PREFIX}${name}`;
    const journal = () => db.select().from(jobs).where(eq(jobs.name, journalName)).orderBy(jobs.createdAt);
    const fixture = await seedFixture("race");
    const loserGate = deferred();
    const winnerGate = deferred();
    const started: Array<Promise<unknown>> = [];

    try {
      expectSeededBaseline(fixture);
      const loser = runScheduledJob(materializeAfter(fixture, name, LOCK_KEY_BASE, loserGate.gate), undefined, SLOT);
      started.push(loser);
      await vi.waitFor(async () => expect((await journal()).map((row) => row.status)).toEqual(["running"]));
      const winner = runScheduledJob(materializeAfter(fixture, name, LOCK_KEY_BASE, winnerGate.gate), unlocked, SLOT);
      started.push(winner);
      await vi.waitFor(async () => expect((await journal()).map((row) => [row.status, row.lastError])).toEqual([
        ["failed", "RUN_SUPERSEDED"], ["running", null],
      ]));

      // The superseded loser wakes and tries to book the due occurrence.
      loserGate.release();
      expect(await loser).toEqual({ status: "failed", errorCode: "RUN_SUPERSEDED", summary: null });
      await expectUntouched(fixture);

      winnerGate.release();
      expect(await winner).toEqual({ status: "completed", summary: { processed: 1, failed: 0 } });

      const rows = await fixture.ledgerRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].amount).toBe(RULE_AMOUNT);
      expect(await fixture.balance()).toBe(OPENING_MINUS_RULE);
      const audited = await db.select({ id: auditLogs.id }).from(auditLogs)
        .where(and(eq(auditLogs.householdId, fixture.householdId), eq(auditLogs.entityId, rows[0].id)));
      expect(audited).toHaveLength(1);
      // The seeded receipt is unchanged and the winner's one processed row follows it.
      const history = await fixture.history();
      expect(history).toHaveLength(2);
      expect(history[0]).toEqual(fixture.baselineHistory[0]);
      expect(history[1]).toMatchObject({ recurringTransactionId: fixture.ruleId, action: "processed", linkedTransactionId: rows[0].id });
      expect((await journal()).map((row) => [row.status, row.lastError])).toEqual([
        ["failed", "RUN_SUPERSEDED"], ["completed", null],
      ]);
    } finally {
      // Never leave a started job pending at teardown, whichever assertion ended the test.
      loserGate.release();
      winnerGate.release();
      await Promise.allSettled(started);
      await db.delete(jobs).where(eq(jobs.name, journalName));
      await fixture.cleanup();
    }
  });

  it("rejects the write when the lease is lost while the fence reads the run's journal row", async () => {
    const name = `test.ops013-fence-lease-${tag}`;
    const journalName = `${SCHEDULED_RUN_PREFIX}${name}`;
    const fixture = await seedFixture("lease");
    // The fence's first lease read finds it held; every read after that (the one
    // made once the journal row is locked) finds it lost.
    let hasWorkStarted = false;
    let leaseReads = 0;
    const lostDuringRead: JobRunDependencies = {
      ...defaultJobRunDependencies,
      withLock: async (_request, work) => ({
        acquired: true, result: await work({ isLost: () => hasWorkStarted && ++leaseReads > 1, onRenewed: () => undefined }),
      }),
    };

    try {
      expectSeededBaseline(fixture);
      const job = materializeAfter(fixture, name, LOCK_KEY_BASE + 1, Promise.resolve());
      const run: typeof job.run = (period) => { hasWorkStarted = true; return job.run(period); };
      const outcome = await runScheduledJob({ ...job, run }, lostDuringRead, SLOT);
      expect(outcome).toEqual({ status: "failed", errorCode: "LOCK_LOST", summary: null });
      await expectUntouched(fixture);
    } finally {
      await db.delete(jobs).where(eq(jobs.name, journalName));
      await fixture.cleanup();
    }
  });
});
