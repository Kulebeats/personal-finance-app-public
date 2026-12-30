import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts, recurringTransactions, transactions, type InsertRecurringTransaction } from "@shared/schema";
import { db } from "../../../db";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const endpoint = "/api/recurring";
const januaryDue = "2027-01-31";
const februaryDue = "2027-02-28";

type Schedule = Partial<Pick<InsertRecurringTransaction,
  "frequency" | "nextDueDate" | "startDate" | "dayOfMonth" | "intervalUnit" | "intervalValue"
>>;

function signedPost(path: string) {
  const actor = actors.get("member")!;
  return request(app).post(path).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

async function createRule(schedule: Schedule = {}) {
  const { body } = await signedPost(endpoint).send({
    accountId: ids.sharedAccount, type: "expense", name: "J10 rent", amount: { amount: "120.00", currency: "ZMW" },
    frequency: "monthly", startDate: "2027-01-15", nextDueDate: januaryDue, ...schedule,
  }).expect(201);
  return body.data.id as string;
}

async function readRule(id: string) {
  const [rule] = await db.select().from(recurringTransactions).where(eq(recurringTransactions.id, id));
  return rule;
}

async function expectSkip(id: string, occurrenceDate: string, nextDueDate: string, dayOfMonth: number | null) {
  const { body } = await signedPost(`${endpoint}/${id}/skip`).send({ occurrenceDate }).expect(200);
  expect(body.data).toMatchObject({ nextDueDate, dayOfMonth });
  expect(await readRule(id)).toMatchObject({ nextDueDate, dayOfMonth, totalOccurrences: 0, lastOccurredDate: null });
}

async function balances() {
  return db.select({ id: accounts.id, balance: accounts.balance, availableBalance: accounts.availableBalance })
    .from(accounts).where(eq(accounts.householdId, a)).orderBy(accounts.id);
}

describe("J10 signed manual recurring schedule day", () => {
  beforeAll(start, 20_000);
  beforeEach(resetAccountsAndMembership);
  afterEach(async () => {
    await db.delete(transactions).where(eq(transactions.householdId, a));
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
  });
  afterAll(stop);

  it("stores the first due day, clamps in February, and recovers the 31st in March without posting", async () => {
    const beforeBalances = await balances();
    const id = await createRule();
    expect(await readRule(id)).toMatchObject({ startDate: "2027-01-15", nextDueDate: januaryDue, dayOfMonth: 31 });

    await expectSkip(id, januaryDue, februaryDue, 31);
    await expectSkip(id, februaryDue, "2027-03-31", 31);

    expect(await db.select().from(transactions).where(eq(transactions.householdId, a))).toEqual([]);
    expect(await balances()).toEqual(beforeBalances);
  });

  it("honors an explicit numeric day", async () => {
    const id = await createRule({ dayOfMonth: 25 });
    expect(await readRule(id)).toMatchObject({ nextDueDate: januaryDue, dayOfMonth: 25 });
    await expectSkip(id, januaryDue, "2027-02-25", 25);
  });

  it("preserves an explicitly unanchored manual schedule", async () => {
    const id = await createRule({ dayOfMonth: null });
    expect(await readRule(id)).toMatchObject({ nextDueDate: januaryDue, dayOfMonth: null });
    await expectSkip(id, januaryDue, februaryDue, null);
    await expectSkip(id, februaryDue, "2027-03-28", null);
  });

  it("advances a stored unanchored rule without inferring a day from its history", async () => {
    const [legacy] = await db.insert(recurringTransactions).values({
      householdId: a, accountId: ids.sharedAccount, type: "expense", name: "J10 legacy rent", amount: "120.00",
      frequency: "monthly", startDate: januaryDue, nextDueDate: februaryDue, dayOfMonth: null,
    }).returning({ id: recurringTransactions.id });
    await expectSkip(legacy.id, februaryDue, "2027-03-28", null);
  });

  it.each(["quarterly", "semi_annually", "annually", "yearly"] as const)("stores the day for %s schedules", async frequency => {
    const id = await createRule({ frequency });
    expect(await readRule(id)).toMatchObject({ nextDueDate: januaryDue, dayOfMonth: 31 });
  });

  it.each(["daily", "weekly", "biweekly"] as const)("leaves the day unset for %s schedules", async frequency => {
    const id = await createRule({ frequency });
    expect(await readRule(id)).toMatchObject({ nextDueDate: januaryDue, dayOfMonth: null, dayOfWeek: null });
  });

  it.each([
    ["days", null], ["weeks", null], ["months", 31], ["years", 31],
  ] as const)("uses the day anchor for the appropriate custom intervals in %s", async (intervalUnit, dayOfMonth) => {
    const id = await createRule({ frequency: "custom", intervalUnit, intervalValue: 2 });
    expect(await readRule(id)).toMatchObject({ nextDueDate: januaryDue, dayOfMonth });
  });
});
