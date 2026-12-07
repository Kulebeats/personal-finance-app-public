/**
 * OPS-013 financial write fencing against real Postgres.
 *
 * Two runners claim the same job and scheduled period. The first (the late
 * loser) is superseded while it is still working and has not noticed: its
 * advisory lock is not what stopped it. The journal already rejects its late
 * close; this test proves its financial write is rejected too, so the period
 * has exactly one ledger effect, the winner's.
 */
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, categories, categoryGroups, households, jobs, recurringTransactionHistory,
  recurringTransactionLinks, recurringTransactions, transactions, users,
} from "@shared/schema";
import { db } from "../../../db";
import { createTestHousehold, createTestUser } from "../../../__tests__/fixtures";
import { recordRecurringDenomination } from "../../../services/recurring/RecurringDenomination";
import { recurringService } from "../../../services/RecurringService";
import { SCHEDULED_RUN_PREFIX } from "../jobJournal";
import {
  defaultJobRunDependencies, runScheduledJob, type JobRunDependencies, type ScheduledJobDefinition,
} from "../scheduledJob";

const tag = randomUUID().slice(0, 8);
const JOB = `test.ops013-fence-${tag}`;
const LOCK_KEY = 1_800_000_000 + Number.parseInt(tag.slice(0, 4), 16);
const SLOT = new Date("2026-11-17T01:00:00.000Z");
const DUE_DATE = "2024-02-01";
const RULE_AMOUNT = "100.00";
const OPENING_BALANCE = "5000.00";
const OPENING_MINUS_RULE = "4900.00";

const journalName = `${SCHEDULED_RUN_PREFIX}${JOB}`;
const journal = () => db.select().from(jobs).where(eq(jobs.name, journalName)).orderBy(jobs.createdAt);
const deferred = () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { gate, release };
};

describe("OPS-013 financial write fencing (real Postgres)", () => {
  let householdId = "";
  let userId = "";
  let accountId = "";
  let ruleId = "";

  beforeAll(async () => {
    const user = createTestUser({ email: `ops013-fence-${tag}@example.invalid`, username: `ops013-fence-${tag}` });
    const household = createTestHousehold(user.id, { name: `ops013-fence-${tag}` });
    householdId = household.id;
    userId = user.id;
    await db.insert(households).values({ id: household.id, name: household.name, currency: household.currency });
    await db.insert(users).values({
      id: user.id, email: user.email, username: user.username, passwordHash: user.passwordHash,
      fullName: user.fullName, emailVerified: user.emailVerified, mfaEnabled: user.mfaEnabled,
      failedLoginAttempts: user.failedLoginAttempts, lockedUntil: user.lockedUntil,
    });
    accountId = randomUUID();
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
    ruleId = randomUUID();
    const [rule] = await db.insert(recurringTransactions).values({
      id: ruleId, householdId, accountId, categoryId, name: "fence-rule", amount: RULE_AMOUNT, type: "expense",
      frequency: "monthly", startDate: "2024-01-01", nextDueDate: DUE_DATE, isActive: true, isPaused: false,
    }).returning();
    await db.transaction((tx) => recordRecurringDenomination(tx, rule, "ZMW", userId, "trusted_recovery"));
  });

  afterAll(async () => {
    await db.delete(jobs).where(like(jobs.name, `${SCHEDULED_RUN_PREFIX}test.ops013-fence-%-${tag}`));
    if (!householdId) return;
    await db.delete(recurringTransactionHistory).where(eq(recurringTransactionHistory.recurringTransactionId, ruleId));
    await db.delete(recurringTransactionLinks).where(eq(recurringTransactionLinks.recurringTransactionId, ruleId));
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, householdId));
    await db.delete(categories).where(eq(categories.householdId, householdId));
    await db.delete(categoryGroups).where(eq(categoryGroups.householdId, householdId));
    await db.delete(accounts).where(eq(accounts.householdId, householdId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(households).where(eq(households.id, householdId));
  });

  const ledgerRows = () => db.select({ id: transactions.id, amount: transactions.amount }).from(transactions)
    .where(eq(transactions.recurringTransactionId, ruleId));

  /** A job that waits at `gate`, then materializes the household's due rule through the real service. */
  const materializeAfter = (gate: Promise<void>): ScheduledJobDefinition => ({
    name: JOB, cron: "0 1 * * *", lockKey: LOCK_KEY,
    run: async () => {
      await gate;
      const result = await recurringService.processRecurring(householdId, DUE_DATE);
      return { processed: result.created, failed: result.errors.length };
    },
  });

  // The winner models a runner whose period lock the loser never saw taken: the lock is not honoured.
  const unlocked: JobRunDependencies = {
    ...defaultJobRunDependencies,
    withLock: async (_request, work) => ({ acquired: true, result: await work({ isLost: () => false, onRenewed: () => undefined }) }),
  };

  it("lets a superseded late loser write nothing while the winner books the period's one ledger effect", async () => {
    const loserGate = deferred();
    const winnerGate = deferred();

    const loser = runScheduledJob(materializeAfter(loserGate.gate), undefined, SLOT);
    await vi.waitFor(async () => expect((await journal()).map((row) => row.status)).toEqual(["running"]));
    const winner = runScheduledJob(materializeAfter(winnerGate.gate), unlocked, SLOT);
    await vi.waitFor(async () => expect((await journal()).map((row) => [row.status, row.lastError])).toEqual([
      ["failed", "RUN_SUPERSEDED"], ["running", null],
    ]));

    // The superseded loser wakes and tries to book the due occurrence.
    loserGate.release();
    expect(await loser).toEqual({ status: "failed", errorCode: "RUN_SUPERSEDED", summary: null });
    expect(await ledgerRows(), "the superseded run committed a ledger row").toEqual([]);

    winnerGate.release();
    expect(await winner).toEqual({ status: "completed", summary: { processed: 1, failed: 0 } });

    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe(RULE_AMOUNT);
    const [account] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, accountId));
    expect(account.balance).toBe(OPENING_MINUS_RULE);
    const audited = await db.select({ id: auditLogs.id }).from(auditLogs)
      .where(and(eq(auditLogs.householdId, householdId), eq(auditLogs.entityId, rows[0].id)));
    expect(audited).toHaveLength(1);
    expect((await journal()).map((row) => [row.status, row.lastError])).toEqual([
      ["failed", "RUN_SUPERSEDED"], ["completed", null],
    ]);
  });
});
