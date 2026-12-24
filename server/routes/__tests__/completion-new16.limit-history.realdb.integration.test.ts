// NEW-16: changing a recurring limit first saves the old one for each earlier
// month the budget still proves, so rollover keeps working after the edit.
// Edits run at a chosen instant through the service; reads are real HTTP.
import { randomUUID } from "node:crypto";
import { and, asc, eq, lt } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdPreferences, households, transactions } from "@shared/schema";
import { db } from "../../db";
import { budgetService } from "../../services/BudgetService";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const group = randomUUID(), category = randomUUID(), budgetId = randomUUID();
const JANUARY = new Date("2026-01-05T08:00:00Z"), MARCH = "2026-03-10T09:00:00Z";
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const actor = () => ({ userId: actors.get("member")!.id });

/** Only the edit sees this clock; signed requests keep the real one. */
async function at<T>(instant: string, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(instant));
  try { return await run(); } finally { vi.useRealTimers(); }
}
const editLimit = (amount: string) => budgetService.updateBudget(budgetId, zmw(amount), a, actor());
const progress = async (month: number) => {
  const member = actors.get("member")!;
  return (await request(app).get("/api/budgets/progress").query({ year: 2026, month }).set("Cookie", member.cookie)
    .set("X-Capital-Subject", member.id).set("X-Capital-Household", a).expect(200)).body;
};
const setZone = (timeZone: string) => db.update(households).set({ timeZone }).where(eq(households.id, a));
const stored = async () => (await db.select().from(budgets).where(eq(budgets.id, budgetId)))[0];
/** Saved periods before `until`, as [month, limit, version]. */
const savedBefore = async (until: string) => (await db.select().from(budgetPeriods)
  .where(and(eq(budgetPeriods.budgetId, budgetId), lt(budgetPeriods.startDate, until))).orderBy(asc(budgetPeriods.startDate)))
  .map(row => [row.startDate.slice(0, 7), row.budgetAmount, row.version]);

async function clean() {
  await db.delete(transactions).where(eq(transactions.householdId, a));
  await db.delete(budgets).where(eq(budgets.householdId, a));
  await db.delete(categories).where(eq(categories.householdId, a));
  await db.delete(categoryGroups).where(eq(categoryGroups.householdId, a));
  await db.delete(auditLogs).where(eq(auditLogs.householdId, a));
  await db.delete(householdPreferences).where(eq(householdPreferences.householdId, a));
}

describe("NEW-16 a limit edit keeps the earlier months' limits", () => {
  beforeAll(async () => { await start(); await resetAccountsAndMembership(); }, 60_000);
  beforeEach(async () => {
    await clean();
    await db.insert(householdPreferences).values({ householdId: a, autoRolloverBudget: true, rolloverPercentage: 100 });
    await db.insert(categoryGroups).values({ id: group, householdId: a, name: "NEW-16 history", type: "expenses", budgetMode: "by_category", displayOrder: 0 });
    await db.insert(categories).values({ id: category, householdId: a, groupId: group, name: "NEW-16 history groceries", includeInBudget: true, displayOrder: 0 });
    await db.insert(budgets).values({ id: budgetId, householdId: a, categoryId: category, name: "NEW-16 history budget", amount: "1000.00",
      currency: "ZMW", period: "monthly", rolloverEnabled: true, createdAt: JANUARY, updatedAt: JANUARY });
    await db.insert(transactions).values([["2026-01-09", "550.00"], ["2026-02-09", "100.00"], ["2026-03-09", "50.00"]].map(([date, amount]) => ({
      householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("member")!.id, categoryId: category, date,
      name: "NEW-16 history expense", amount, currency: "ZMW", type: "expense" as const, source: "manual" as const, isPending: false, isPrivate: false })));
  });
  afterEach(async () => { await db.update(households).set({ timeZone: null }).where(eq(households.id, a)); });
  afterAll(async () => { await clean(); await stop(); });

  it("carries the old limit for months one and two and the new one from month three", async () => {
    await at(MARCH, async () => {
      await editLimit("1200.00");
      await budgetService.updateBudgetForecast(a, budgetId, { year: 2026, month: 3, ...zmw("1200.00"), applyScope: "all_future", months: 12 }, actor());
    });
    expect(await savedBefore("2026-03-01")).toEqual([["2026-01", "1000.00", 1], ["2026-02", "1000.00", 1]]);

    // (1000 - 550) + (1000 - 100) = 1350 into March; then + 1200 - 50 = 2500 into April.
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1200.00"), spent: zmw("50.00"), remaining: zmw("2500.00") })]);
    expect((await progress(4)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1200.00"), remaining: zmw("3700.00") })]);
    expect((await progress(2)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1000.00"), remaining: zmw("1350.00") })]);

    const audits = await db.select().from(auditLogs).where(and(eq(auditLogs.householdId, a), eq(auditLogs.entityId, budgetId)));
    expect(audits.filter(row => JSON.stringify(row.details).includes("savedEarlierLimits"))).toMatchObject([{ action: "UPDATE", entityType: "budget",
      details: { changes: { amount: { from: "1000.00", to: "1200.00" } },
        savedEarlierLimits: { amount: "1000.00", currency: "ZMW", months: ["2026-01", "2026-02"] } } }]);
  });

  it("writes no month and leaves the budget as it was when the same amount is saved", async () => {
    const before = await stored();
    await at(MARCH, () => editLimit("1000.00"));
    expect(await stored()).toEqual(before);
    expect(await savedBefore("2027-01-01")).toEqual([]);
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id: budgetId, remaining: zmw("2300.00") })]);
  });

  it("leaves a month the budget could not prove unproven", async () => {
    await db.update(budgets).set({ updatedAt: new Date("2026-02-10T00:00:00Z") }).where(eq(budgets.id, budgetId));
    await at(MARCH, () => editLimit("1200.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-02", "1000.00", 1]]);
    const march = await progress(3);
    expect(march.data).toEqual([]);
    expect(march.meta.unavailableBudgets).toEqual([expect.objectContaining({ id: budgetId,
      reason: expect.objectContaining({ code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE" }) })]);
  });

  it("keeps each month's own limit across edits in two different months", async () => {
    await at("2026-02-10T09:00:00Z", () => editLimit("1200.00"));
    await at(MARCH, () => editLimit("1500.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "1000.00", 1], ["2026-02", "1200.00", 1]]);
    // (1000 - 550) + (1200 - 100) = 1550; 1550 + 1500 - 50 = 3000.
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1500.00"), remaining: zmw("3000.00") })]);
  });

  it("saves each month once under two concurrent edits and never changes a period already there", async () => {
    await db.insert(budgetPeriods).values({ budgetId, startDate: "2026-01-01", endDate: "2026-01-31", budgetAmount: "900.00", currency: "ZMW", version: 4 });
    await at(MARCH, () => Promise.all([editLimit("1200.00"), editLimit("1300.00")]));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "900.00", 4], ["2026-02", "1000.00", 1]]);
    expect(["1200.00", "1300.00"]).toContain((await stored()).amount);
  });

  it("treats 00:30 on 1 March in Lusaka as a March edit, although it is still February in UTC", async () => {
    await setZone("Africa/Lusaka");
    await at("2026-02-28T22:30:00Z", () => editLimit("1200.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "1000.00", 1], ["2026-02", "1000.00", 1]]);
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1200.00"), remaining: zmw("2500.00") })]);
  });

  it("never takes a March limit in Lusaka as proof for an unproven February, although its stamp is February in UTC", async () => {
    await setZone("Africa/Lusaka");
    // Changed at 00:10 on 1 March in Lusaka, before edits saved the earlier
    // months. January has a saved limit, so only February is unproven.
    await db.update(budgets).set({ updatedAt: new Date("2026-02-28T22:10:00Z") }).where(eq(budgets.id, budgetId));
    await db.insert(budgetPeriods).values({ budgetId, startDate: "2026-01-01", endDate: "2026-01-31", budgetAmount: "1000.00", currency: "ZMW" });
    const expectSetAside = async () => {
      const march = await progress(3);
      expect(march.data).toEqual([]);
      expect(march.meta.unavailableBudgets).toEqual([expect.objectContaining({ id: budgetId,
        reason: expect.objectContaining({ code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE" }) })]);
    };
    await expectSetAside();
    await at("2026-02-28T22:30:00Z", () => editLimit("1200.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "1000.00", 1]]);
    await expectSetAside();
  });

  it("treats 00:30Z on 1 March in New York as a February edit, for a March read and an April edit", async () => {
    await setZone("America/New_York");
    await at("2026-03-01T00:30:00Z", () => editLimit("1200.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "1000.00", 1]]);
    // (1000 - 550) + (1200 - 100) = 1550; 1550 + 1200 - 50 = 2700.
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1200.00"), remaining: zmw("2700.00") })]);

    await at("2026-04-10T09:00:00Z", () => editLimit("1500.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "1000.00", 1], ["2026-02", "1200.00", 1], ["2026-03", "1200.00", 1]]);
    expect((await progress(4)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1500.00"), remaining: zmw("4200.00") })]);
  });

  // A row from before the stored months: its month is known only when every zone
  // from UTC-12 to UTC+14 agrees. March alone leaves 1000 - 50 = 950; a February
  // start adds 1000 - 100 = 900.
  it.each([
    { stamp: "2026-02-28T09:59:59Z", remaining: "1850.00" },
    { stamp: "2026-02-28T10:00:00Z", remaining: null },
    { stamp: "2026-03-01T11:59:59Z", remaining: null },
    { stamp: "2026-03-01T12:00:00Z", remaining: "950.00" },
  ])("reads a row stamped $stamp without stored months as $remaining", async ({ stamp, remaining }) => {
    await setZone("Africa/Lusaka");
    await db.update(budgets).set({ createdAt: new Date(stamp), updatedAt: new Date(stamp) }).where(eq(budgets.id, budgetId));
    const march = await progress(3);
    expect(march.data).toEqual(remaining === null ? [] : [expect.objectContaining({ id: budgetId, remaining: zmw(remaining) })]);
    expect(march.meta.unavailableBudgets).toHaveLength(remaining === null ? 1 : 0);
    // Nothing can be carried into the earliest month it may have started in.
    expect((await progress(2)).data).toEqual([expect.objectContaining({ id: budgetId, remaining: zmw("900.00") })]);
  });

  it("keeps the UTC month of an edit for a household with no zone", async () => {
    await at("2026-02-28T22:30:00Z", () => editLimit("1200.00"));
    expect(await savedBefore("2027-01-01")).toEqual([["2026-01", "1000.00", 1]]);
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id: budgetId, amount: zmw("1200.00"), remaining: zmw("2700.00") })]);
  });
});
