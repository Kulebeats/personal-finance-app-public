import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { grzTBills, investmentSipOccurrences, jobs, recurringExecutionLog } from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";
import { SCHEDULED_RUN_PREFIX, type JobSummary } from "../../core/scheduling/jobJournal";
import {
  defaultJobRunDependencies, runScheduledJob, type JobRunDependencies, type ScheduledJobDefinition,
} from "../../core/scheduling/scheduledJob";
import { db } from "../../db";
import { businessAuditService } from "../../services/BusinessAuditService";
import { calendarClock } from "../../services/householdCalendarToday";
import { processDueInvestments } from "../../services/investment/processDueInvestments";
import { processTBillMaturities } from "../../services/investment/processTBillMaturities";
import * as sipAuthorization from "../../services/investment/sipExecutionAuthorization";
import { createSignedPlan, password } from "./completion-c3-06.price-confirmation.fixture";
import {
  cleanConfirmationFixture, configureConfirmationCalendar, confirmationInput, confirmationPath,
  confirmationSnapshot, createConfirmationFixture, occurrencesPath, seedConfirmationFixture, signedConfirmation,
  type ConfirmationFixture,
} from "./completion-c3-06.sip-confirmation.fixture";
import { expectPendingSipAuditDelta, SIP_PENDING_OCCURRENCE_EVENT } from "./sip-pending-audit.fixture";

const DAY = "2024-02-15";
const NEXT_MONTH = "2024-03-15";
const SLOT = new Date(DAY + "T12:00:00Z");
const TIMEOUT = 40_000;

let app: Awaited<ReturnType<typeof getTestApp>>;
let passwordHash: string;
let fixture: ConfirmationFixture;
let billId: string | undefined;

beforeAll(async () => {
  app = await getTestApp();
  passwordHash = await hashPassword(password);
}, TIMEOUT);

beforeEach(async () => {
  fixture = { ...createConfirmationFixture(), today: DAY };
  billId = undefined;
  await seedConfirmationFixture(fixture, app, passwordHash);
  await configureConfirmationCalendar(app, fixture);
  vi.spyOn(calendarClock, "now").mockReturnValue(SLOT);
}, TIMEOUT);

afterEach(async () => {
  vi.restoreAllMocks();
  if (billId) await db.delete(grzTBills).where(eq(grzTBills.id, billId));
  await cleanConfirmationFixture(fixture);
}, TIMEOUT);

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function jobFor(label: string, work: () => Promise<JobSummary>) {
  const tag = randomUUID();
  const name = `test.ops013-investment-${label}-${tag}`;
  const scope = eq(jobs.name, SCHEDULED_RUN_PREFIX + name);
  const job: ScheduledJobDefinition = {
    name, cron: "0 12 * * *", lockKey: 1_900_000_000 + Number.parseInt(tag.slice(0, 6), 16), run: work,
  };
  return {
    job,
    read: () => db.select().from(jobs).where(scope),
    cleanup: () => db.delete(jobs).where(scope),
  };
}

// Only lock acquisition is simulated. The journal, ALS scope, and worker
// transactions remain real. The original runner holds the ordinary job lock.
function unlocked(isLost: () => boolean): JobRunDependencies {
  return {
    ...defaultJobRunDependencies,
    withLock: async (_request, work) => ({
      acquired: true, result: await work({ isLost, onRenewed: () => undefined }),
    }),
  };
}

async function expectLostLease(label: string, work: () => Promise<JobSummary>, untouched: () => Promise<void>) {
  let hasWorkStarted = false;
  let checks = 0;
  const run = jobFor(label + "-lease", () => { hasWorkStarted = true; return work(); });
  try {
    // The work's first check succeeds; the check after locking the running journal row fails.
    const outcome = await runScheduledJob(run.job, unlocked(() => hasWorkStarted && ++checks > 1), SLOT);
    expect(outcome).toEqual({ status: "failed", errorCode: "LOCK_LOST", summary: null });
    expect(await run.read()).toMatchObject([{ status: "failed", lastError: "LOCK_LOST", result: null }]);
    await untouched();
  } finally {
    await run.cleanup();
  }
}

async function expectOnlyWinnerWrites(label: string, work: () => Promise<JobSummary>,
  summary: JobSummary, untouched: () => Promise<void>) {
  const run = jobFor(label, work);
  const oldGate = deferred(), winnerGate = deferred();
  const held = (gate: ReturnType<typeof deferred>): ScheduledJobDefinition => ({
    ...run.job,
    run: async () => { await gate.wait; return work(); },
  });
  const pending: Promise<unknown>[] = [];
  try {
    expect(await run.read()).toEqual([]);
    const loser = runScheduledJob(held(oldGate), defaultJobRunDependencies, SLOT);
    pending.push(loser);
    void loser.catch(() => undefined);
    await vi.waitFor(async () => expect(await run.read()).toMatchObject([{ status: "running" }]), { timeout: 8_000 });
    const [old] = await run.read();
    const winner = runScheduledJob(held(winnerGate), unlocked(() => false), SLOT);
    pending.push(winner);
    void winner.catch(() => undefined);
    await vi.waitFor(async () => {
      const rows = await run.read();
      expect(rows).toHaveLength(2);
      expect(rows.find(row => row.id === old.id)).toMatchObject({ status: "failed", lastError: "RUN_SUPERSEDED" });
      expect(rows.find(row => row.id !== old.id)).toMatchObject({ status: "running", idempotencyKey: old.idempotencyKey });
    }, { timeout: 8_000 });

    oldGate.release();
    expect(await loser).toEqual({ status: "failed", errorCode: "RUN_SUPERSEDED", summary: null });
    await untouched();
    await expectLostLease(label, work, untouched);

    winnerGate.release();
    expect(await winner).toEqual({ status: "completed", summary });
    const journal = await run.read();
    expect(journal).toHaveLength(2);
    expect(journal.find(row => row.id === old.id)).toMatchObject({ status: "failed", lastError: "RUN_SUPERSEDED", result: null });
    expect(journal.find(row => row.id !== old.id)).toMatchObject({
      status: "completed", lastError: null, result: summary, idempotencyKey: old.idempotencyKey,
    });
    expect(await runScheduledJob(run.job, defaultJobRunDependencies, SLOT))
      .toEqual({ status: "skipped", reason: "PERIOD_DONE" });
  } finally {
    oldGate.release();
    winnerGate.release();
    await Promise.allSettled(pending);
    await run.cleanup();
  }
}

async function seedSip() {
  const plan = await createSignedPlan(app, fixture);
  const authorize = sipAuthorization.lockSipExecutionAuthorization;
  // Candidates outside this fixture are stopped before the authority path, so
  // neither their occurrence writer nor their failure-log writer can run.
  vi.spyOn(sipAuthorization, "lockSipExecutionAuthorization").mockImplementation((tx, candidate, cutoff) =>
    candidate.id === plan.id ? authorize(tx, candidate, cutoff) : Promise.resolve(null),
  );
  const work = async () => {
    const { held, failed } = await processDueInvestments();
    return { held, failed };
  };
  const read = async () => ({
    ...await confirmationSnapshot(fixture),
    logs: await db.select().from(recurringExecutionLog).where(eq(recurringExecutionLog.recurringInvestmentId, plan.id))
      .orderBy(recurringExecutionLog.id),
  });
  return { plan, work, read };
}

describe("OPS-013 scheduled investment write fences", () => {
  it("withholds the old SIP occurrence, cursor and audit; the winner holds once and a signed fill still works", async () => {
    const { plan, work, read } = await seedSip();
    const before = await read();
    expect(before).toMatchObject({
      plans: [expect.objectContaining({ id: plan.id, nextExecutionDate: DAY })], occurrences: [], fences: [], logs: [],
    });
    await expectOnlyWinnerWrites("sip", work, { held: 1, failed: 0 }, async () => {
      expect(await read()).toEqual(before);
    });

    const after = await read();
    expect(after).toEqual({
      ...before, audits: expect.any(Array),
      plans: [{ ...before.plans[0], nextExecutionDate: NEXT_MONTH, updatedAt: expect.any(Date) }],
      fences: [expect.objectContaining({ plan_id: plan.id, terminal: false })],
      occurrences: [expect.objectContaining({ plan_id: plan.id, state: "pending" })],
    });
    expectPendingSipAuditDelta(before.audits, after.audits, [{
      planId: plan.id, originalDueDate: DAY, householdId: fixture.homeHouseholdId,
    }]);

    const listed = await signedConfirmation(app, fixture, "home", "get", occurrencesPath(plan.id)).expect(200);
    expect(listed.body.data).toMatchObject([{ planId: plan.id, scheduledDate: DAY, state: "pending" }]);
    const signed = await signedConfirmation(app, fixture, "home", "post", confirmationPath(plan.id, DAY))
      .send(confirmationInput(fixture)).expect(200);
    expect(signed.body.data.occurrence).toMatchObject({ state: "closed", occurrenceRevision: 1 });
    const confirmed = await read();
    expect(confirmed.purchases).toHaveLength(2);
    expect(confirmed.lots).toHaveLength(2);
    expect(confirmed.proofs).toHaveLength(2);
    expect(confirmed.accounts).toEqual(after.accounts);
    expect(confirmed.cash).toEqual(after.cash);
  }, TIMEOUT);

  it("fences the separate SIP failure-log write when a real occurrence transaction rolls back after lease loss", async () => {
    const { plan, work, read } = await seedSip();
    const before = await read();
    let lost = false;
    let sawStagedOccurrence = false;
    const log = businessAuditService.log.bind(businessAuditService);
    const fault = vi.spyOn(businessAuditService, "log").mockImplementation(async entry => {
      if (entry.entityId !== plan.id || entry.details?.event !== SIP_PENDING_OCCURRENCE_EVENT || !entry.tx) {
        return log(entry);
      }
      const staged = await entry.tx.select().from(investmentSipOccurrences)
        .where(eq(investmentSipOccurrences.planId, plan.id));
      sawStagedOccurrence = staged.length === 1 && staged[0].state === "pending";
      lost = true;
      throw new Error("Synthetic pending SIP audit failure after staging");
    });
    const run = jobFor("sip-failed-append", work);
    try {
      const outcome = await runScheduledJob(run.job, unlocked(() => lost), SLOT);
      expect(sawStagedOccurrence).toBe(true);
      expect(outcome).toEqual({ status: "failed", errorCode: "LOCK_LOST", summary: null });
      expect(await run.read()).toMatchObject([{ status: "failed", lastError: "LOCK_LOST", result: null }]);
      expect(await read()).toEqual(before);
    } finally {
      fault.mockRestore();
      await run.cleanup();
    }
  }, TIMEOUT);

  it("withholds the old T-bill mark and audit; the winner marks once and a signed receipt still settles", async () => {
    const id = randomUUID();
    billId = id;
    await db.insert(grzTBills).values({
      id, householdId: fixture.homeHouseholdId, accountId: fixture.homeAccountId,
      tbillName: "OPS-013 synthetic bill", tenorDays: 364, faceValue: "10000.00", purchasePrice: "8000.00",
      purchaseDate: "2023-02-15", maturityDate: DAY, status: "active",
    });
    // Limit the global scan to this bill. The real worker still locks it and
    // rechecks status and the household date before deciding what to write.
    const scan = db.query.grzTBills.findMany.bind(db.query.grzTBills);
    vi.spyOn(db.query.grzTBills, "findMany").mockImplementation(() => scan({ where: eq(grzTBills.id, id) }));
    const work = async () => {
      const { matured, failed } = await processTBillMaturities();
      return { matured, failed };
    };
    const read = async () => ({
      ...await confirmationSnapshot(fixture),
      bill: await db.select().from(grzTBills).where(eq(grzTBills.id, id)),
    });
    const before = await read();
    expect(before.bill).toMatchObject([{ status: "active", maturityWithholdingTax: null, maturityNetProceeds: null }]);
    await expectOnlyWinnerWrites("tbill", work, { matured: 1, failed: 0 }, async () => {
      expect(await read()).toEqual(before);
    });

    const after = await read();
    expect(after).toEqual({
      ...before, audits: expect.any(Array), bill: [{
        ...before.bill[0], status: "awaiting_receipt", maturedDate: DAY,
        maturityWithholdingTax: "300.00", maturityNetProceeds: "9700.00", updatedAt: expect.any(Date),
      }],
    });
    const priorIds = new Set(before.audits.map(row => row.id));
    expect(after.audits.filter(row => priorIds.has(row.id))).toEqual(before.audits);
    expect(after.audits.filter(row => !priorIds.has(row.id))).toMatchObject([{
      householdId: fixture.homeHouseholdId, userId: null, action: "PROCESS", entityType: "grz_tbill", entityId: id,
      details: { actor: "system", trigger: "tbill_maturity", status: "awaiting_receipt",
        netProceeds: "9700.00", withholdingTax: "300.00" },
    }]);

    await signedConfirmation(app, fixture, "home", "post", `/api/grz/tbills/${id}/confirm-receipt`).send({
      operationId: randomUUID(), accountId: fixture.homeAccountId, date: DAY, receiptConfirmed: true,
      receivedAmount: { amount: "9700.00", currency: "ZMW" },
    }).expect(200);
    const settled = await read();
    expect(settled.bill).toMatchObject([{ status: "matured", settlementReceiptDate: DAY }]);
    expect(settled.purchases).toMatchObject([{ type: "maturity", amount: "9700.00" }]);
    expect(settled.cash).toHaveLength(2);
    expect(settled.accounts.find(account => account.id === fixture.homeAccountId)?.balance).toBe("9800.00");
    expect(settled.lots).toEqual([]);
  }, TIMEOUT);
});
