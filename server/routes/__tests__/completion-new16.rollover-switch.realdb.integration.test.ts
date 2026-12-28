// NEW-16: turning a budget's own rollover flag on or off is not evidence that
// its limit changed. The budget dates from last month and has no saved period,
// so this month's carry rests on the recurring limit having stood since then.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdPreferences, transactions } from "@shared/schema";
import { db } from "../../db";
import { budgetService } from "../../services/BudgetService";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const group = randomUUID(), category = randomUUID(), budgetId = randomUUID();
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
let year: number, month: number, lastMonth: Date;
const monthStart = (date: Date) => `${date.toISOString().slice(0, 7)}-01`;

const member = (call: request.Test) => {
  const actor = actors.get("member")!;
  return call.set("Cookie", actor.cookie).set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
};
const update = (patch: Record<string, unknown>) => member(request(app).put(`/api/budgets/${budgetId}`)).send(patch).expect(200);
const progress = () => member(request(app).get("/api/budgets/progress").query({ year, month }));
const stored = async () => (await db.select().from(budgets).where(eq(budgets.id, budgetId)))[0];

/** A limit edited this month before edits saved the earlier months (NEW-16): last month is unproven. */
const editLimitWithoutHistory = () => db.update(budgets)
  .set({ amount: "1200.00", updatedAt: new Date(), limitSinceMonth: monthStart(new Date()) }).where(eq(budgets.id, budgetId));

async function clean() {
  await db.delete(transactions).where(eq(transactions.householdId, a));
  await db.delete(budgets).where(eq(budgets.householdId, a));
  await db.delete(categories).where(eq(categories.householdId, a));
  await db.delete(categoryGroups).where(eq(categoryGroups.householdId, a));
  await db.delete(auditLogs).where(eq(auditLogs.householdId, a));
  await db.delete(householdPreferences).where(eq(householdPreferences.householdId, a));
}

async function expense(date: Date, amount: string, categoryId = category) {
  await db.insert(transactions).values({ householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("member")!.id,
    categoryId, date: date.toISOString().slice(0, 10), name: "NEW-16 switch expense", amount, currency: "ZMW",
    type: "expense", source: "manual", isPending: false, isPrivate: false });
}

/** A 1000.00 budget set last month, with 550.00 spent against it that month. */
async function seedLastMonthBudget(rolloverEnabled: boolean) {
  await db.insert(householdPreferences).values({ householdId: a, autoRolloverBudget: true, rolloverPercentage: 100 });
  await db.insert(categoryGroups).values({ id: group, householdId: a, name: "NEW-16 switch", type: "expenses", budgetMode: "by_category", displayOrder: 0 });
  await db.insert(categories).values({ id: category, householdId: a, groupId: group, name: "NEW-16 switch groceries", includeInBudget: true, displayOrder: 0 });
  await db.insert(budgets).values({ id: budgetId, householdId: a, categoryId: category, name: "NEW-16 switch budget", amount: "1000.00",
    currency: "ZMW", period: "monthly", rolloverEnabled, createdAt: lastMonth, updatedAt: lastMonth,
    createdMonth: monthStart(lastMonth), limitSinceMonth: monthStart(lastMonth) });
  await expense(lastMonth, "550.00");
}

describe("NEW-16 budget rollover switch", () => {
  beforeAll(async () => {
    await start();
    await resetAccountsAndMembership();
    const now = new Date();
    year = now.getUTCFullYear(); month = now.getUTCMonth() + 1;
    lastMonth = new Date(Date.UTC(year, month - 2, 1, 8));
  }, 60_000);
  beforeEach(clean);
  afterAll(async () => { await clean(); await stop(); });

  it("carries last month's unspent amount once the flag is turned on this month, and audits the change", async () => {
    await seedLastMonthBudget(false);

    const saved = await update({ rolloverEnabled: true });
    expect(saved.body.data).toMatchObject({ id: budgetId, rolloverEnabled: true, amount: zmw("1000.00") });
    expect(await stored()).toMatchObject({ rolloverEnabled: true, amount: "1000.00" });
    expect(await db.select().from(auditLogs).where(and(eq(auditLogs.householdId, a), eq(auditLogs.entityId, budgetId))))
      .toMatchObject([{ userId: actors.get("member")!.id, entityType: "budget", action: "UPDATE",
        details: { changes: { rolloverEnabled: { from: false, to: true } } } }]);

    const result = await progress().expect(200);
    expect(result.body.data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1000.00"),
      spent: zmw("0.00"), rolloverIn: zmw("450.00"), remaining: zmw("1450.00") })]);
  });

  it("carries a Fixed group's and the Flexible budget's unspent money apart, counting no expense twice", async () => {
    await db.insert(householdPreferences).values({ householdId: a, autoRolloverBudget: true, rolloverPercentage: 100 });
    const annual = randomUUID(), fixed = randomUUID(), rent = randomUUID(), insurance = randomUUID(), fixedBudget = randomUUID(), flexBudget = randomUUID();
    await db.insert(categoryGroups).values([
      { id: group, householdId: a, name: "Everyday", type: "expenses", budgetMode: "by_category", displayOrder: 0 },
      { id: fixed, householdId: a, name: "Home", type: "expenses", budgetMode: "by_group", displayOrder: 1 },
      { id: annual, householdId: a, name: "Non-Monthly", type: "expenses", budgetMode: "by_category", displayOrder: 2 }]);
    await db.insert(categories).values([
      { id: category, householdId: a, groupId: group, name: "NEW-16 groceries", includeInBudget: true, displayOrder: 0 },
      { id: rent, householdId: a, groupId: fixed, name: "NEW-16 rent", includeInBudget: true, displayOrder: 0 },
      { id: insurance, householdId: a, groupId: annual, name: "NEW-16 insurance", includeInBudget: true, displayOrder: 0 }]);
    const since = { householdId: a, currency: "ZMW", period: "monthly", rolloverEnabled: true, createdAt: lastMonth, updatedAt: lastMonth,
      createdMonth: monthStart(lastMonth), limitSinceMonth: monthStart(lastMonth) };
    await db.insert(budgets).values([
      { ...since, id: fixedBudget, categoryGroupId: fixed, name: "NEW-16 fixed", amount: "200.00" },
      { ...since, id: flexBudget, isFlexBucket: true, name: "NEW-16 flex", amount: "500.00" }]);
    await expense(lastMonth, "100.00", rent);
    const carried = async () => new Map((await progress().expect(200)).body.data
      .map((row: { id: string; rolloverIn: unknown; spent: unknown }) => [row.id, { rolloverIn: row.rolloverIn, spent: row.spent }]));

    expect(await carried()).toEqual(new Map([
      [fixedBudget, { rolloverIn: zmw("100.00"), spent: zmw("0.00") }], [flexBudget, { rolloverIn: zmw("500.00"), spent: zmw("0.00") }]]));

    const thisMonth = new Date(Date.UTC(year, month - 1, 1));
    await expense(lastMonth, "60.00");
    await expense(lastMonth, "40.00", insurance);
    await expense(thisMonth, "20.00");
    await expense(thisMonth, "30.00", rent);
    await expense(thisMonth, "10.00", insurance);
    expect(await carried()).toEqual(new Map([
      [fixedBudget, { rolloverIn: zmw("100.00"), spent: zmw("30.00") }], [flexBudget, { rolloverIn: zmw("440.00"), spent: zmw("20.00") }]]));

    await budgetService.processBudgetRollover(a);
    const saved = await db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, flexBudget));
    expect(saved).toEqual([expect.objectContaining({ rolloverIn: "440.00", spentAmount: "20.00" })]);
  });

  it("keeps the carry after a rename and a threshold change", async () => {
    await seedLastMonthBudget(true);
    await update({ name: "NEW-16 renamed budget", warningThreshold: 70, alertThreshold: 90 });
    const result = await progress().expect(200);
    expect(result.body.data).toEqual([expect.objectContaining({ id: budgetId, name: "NEW-16 renamed budget", remaining: zmw("1450.00") })]);
  });

  it("sets only a budget with an unproven earlier month aside, until its rollover is turned off", async () => {
    await seedLastMonthBudget(true);
    const otherCategory = randomUUID(), otherBudget = randomUUID();
    await db.insert(categories).values({ id: otherCategory, householdId: a, groupId: group, name: "NEW-16 other", includeInBudget: true, displayOrder: 1 });
    await db.insert(budgets).values({ id: otherBudget, householdId: a, categoryId: otherCategory, name: "NEW-16 other budget", amount: "300.00",
      currency: "ZMW", period: "monthly", createdAt: lastMonth, updatedAt: lastMonth });
    await expense(new Date(Date.UTC(year, month - 1, 1)), "40.00");
    const other = expect.objectContaining({ id: otherBudget, spent: zmw("0.00"), remaining: zmw("300.00") });
    const expectSetAside = async () => {
      const { body } = await progress().expect(200);
      expect(body.data).toEqual([other]);
      expect(body.meta.unavailableBudgets).toEqual([expect.objectContaining({ id: budgetId, categoryId: category, rolloverEnabled: true,
        reason: { code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE", message: expect.stringContaining("Turn off rollover for this budget") } })]);
      // The budget still covers its category: the 40.00 is not called unbudgeted.
      expect(body.meta.unbudgetedSpent.expense).toEqual(zmw("0.00"));
    };

    await editLimitWithoutHistory();
    await expectSetAside();
    // The nightly job goes on without it and saves no guessed carry.
    expect(await budgetService.processBudgetRollover(a)).toEqual({ created: 0, updated: 0, total: 0 });
    expect(await db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, budgetId))).toEqual([]);

    await update({ rolloverEnabled: false });
    const shown = await progress().expect(200);
    expect(shown.body.data).toHaveLength(2);
    expect(shown.body.data).toEqual(expect.arrayContaining([other,
      expect.objectContaining({ id: budgetId, spent: zmw("40.00"), remaining: zmw("1160.00") })]));
    expect(shown.body.meta.unavailableBudgets).toEqual([]);

    await update({ rolloverEnabled: true });
    await expectSetAside();
  });

  it("says the category's rollover must be turned off too when that is what keeps the budget aside", async () => {
    await seedLastMonthBudget(true);
    await db.update(categories).set({ rolloverEnabled: true }).where(eq(categories.id, category));
    await editLimitWithoutHistory();
    await update({ rolloverEnabled: false });
    const { body } = await progress().expect(200);
    expect(body.data).toEqual([]);
    expect(body.meta.unavailableBudgets).toEqual([expect.objectContaining({ id: budgetId, rolloverEnabled: false,
      reason: { code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE", message: expect.stringContaining("Rollover is on for its category or group") } })]);
  });
});
