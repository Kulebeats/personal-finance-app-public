// NEW-16: migration 0070 fills the budget months of rows written before it, but
// only where the month is certain. This runs the migration's own UPDATE text on
// rows as they were before the upgrade (both months null).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { asc, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdPreferences, households, transactions } from "@shared/schema";
import { db, pool } from "../../db";
import { calendarClock } from "../../services/householdCalendarToday";
import { a, actors, app, b, ids, resetAccountsAndMembership, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const migration = readFileSync(fileURLToPath(new URL("../../../migrations/0070_new16_budget_limit_months.sql", import.meta.url)), "utf8");
const fillStatements = migration.split("--> statement-breakpoint").filter(part => part.includes('UPDATE "budgets"'));

/** 1 March in Lusaka, 28 February in UTC and New York. */
const NEAR_MONTH_END = new Date("2026-02-28T22:30:00Z"), MID_FEBRUARY = new Date("2026-02-10T12:00:00Z");
const group = randomUUID(), nearCategory = randomUUID(), farCategory = randomUUID();
const near = randomUUID(), far = randomUUID(), unchangedNear = randomUUID(), monthOnly = randomUUID();
const zmw = (amount: string) => ({ amount, currency: "ZMW" });

const owner = (call: request.Test) => {
  const actor = actors.get("owner")!;
  return call.set("Cookie", actor.cookie).set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
};
const changeZone = (timeZone: string) => owner(request(app).put("/api/investments/calendar")).send({ timeZone }).expect(200);
const progress = async (month: number) =>
  (await owner(request(app).get("/api/budgets/progress").query({ year: 2026, month })).expect(200)).body;
const months = async (id: string) => {
  const [row] = await db.select().from(budgets).where(eq(budgets.id, id));
  return [row.createdMonth, row.limitSinceMonth];
};
const periods = () => db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, near)).orderBy(asc(budgetPeriods.startDate));
const legacy = (id: string, householdId: string, at: Date, extra: Partial<typeof budgets.$inferInsert> = {}) => ({
  id, householdId, name: "NEW-16 legacy budget", amount: "1000.00", currency: "ZMW", period: "monthly", rolloverEnabled: true,
  createdAt: at, updatedAt: at, ...extra });
const fill = () => pool.query(fillStatements[0]);

async function clean() {
  await db.delete(transactions).where(inArray(transactions.householdId, [a, b]));
  await db.delete(budgets).where(inArray(budgets.householdId, [a, b]));
  await db.delete(categories).where(inArray(categories.householdId, [a, b]));
  await db.delete(categoryGroups).where(inArray(categoryGroups.householdId, [a, b]));
  await db.delete(auditLogs).where(inArray(auditLogs.householdId, [a, b]));
  await db.delete(householdPreferences).where(inArray(householdPreferences.householdId, [a, b]));
  await db.update(households).set({ timeZone: null }).where(inArray(households.id, [a, b]));
}

describe("NEW-16 migration 0070 on existing budgets", () => {
  beforeAll(async () => { await start(); await resetAccountsAndMembership(); }, 60_000);
  beforeEach(clean);
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await clean(); await stop(); });

  it("has one statement that fills the months", () => { expect(fillStatements).toHaveLength(1); });

  it.each([
    { zone: null, month: "2026-02-01" },
    { zone: "Africa/Lusaka", month: "2026-03-01" },
    { zone: "America/New_York", month: "2026-02-01" },
    { zone: "Africa/Lusaka", month: "2026-03-01", changedAt: new Date("2026-02-28T20:00:00Z") },
    { zone: "Africa/Lusaka", month: null, changedAt: new Date("2026-02-28T22:31:00Z") },
  ])("gives a row near a month end month $month in zone $zone, last changed $changedAt", async ({ zone, month, changedAt }) => {
    await db.update(households).set({ timeZone: zone }).where(eq(households.id, b));
    if (changedAt) await db.insert(auditLogs).values({ householdId: b, userId: actors.get("outsider")!.id, action: "UPDATE", entityType: "household_preferences",
      entityId: b, details: { oldValue: { timeZone: null }, newValue: { timeZone: zone } }, createdAt: changedAt });
    // Another preference change is not a zone change.
    await db.insert(auditLogs).values({ householdId: b, userId: actors.get("outsider")!.id, action: "UPDATE", entityType: "household_preferences",
      entityId: b, details: { oldValue: { name: "Before" }, newValue: { name: "After" } } });
    await db.insert(budgets).values([legacy(unchangedNear, b, NEAR_MONTH_END), legacy(monthOnly, b, NEAR_MONTH_END, { amount: null })]);
    await fill();
    expect(await months(unchangedNear)).toEqual([month, month]);
    expect(await months(monthOnly)).toEqual([month, null]);
  });

  it("leaves only the uncertain row of a household whose zone changed null, set aside until a recorded period settles it", async () => {
    await db.insert(householdPreferences).values({ householdId: a, autoRolloverBudget: true, rolloverPercentage: 100 });
    await db.insert(categoryGroups).values({ id: group, householdId: a, name: "NEW-16 upgrade", type: "expenses", budgetMode: "by_category", displayOrder: 0 });
    await db.insert(categories).values([nearCategory, farCategory].map((id, displayOrder) => ({
      id, householdId: a, groupId: group, name: `NEW-16 upgrade ${displayOrder}`, includeInBudget: true, displayOrder })));
    await db.insert(transactions).values([["2026-02-09", "100.00"], ["2026-03-09", "50.00"]].map(([date, amount]) => ({
      householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("owner")!.id, categoryId: nearCategory, date,
      name: "NEW-16 upgrade expense", amount, currency: "ZMW", type: "expense" as const, source: "manual" as const, isPending: false, isPrivate: false })));
    await changeZone("Africa/Lusaka");
    await db.insert(budgets).values([legacy(near, a, NEAR_MONTH_END, { categoryId: nearCategory }), legacy(far, a, MID_FEBRUARY, { categoryId: farCategory })]);
    await db.insert(budgetPeriods).values({ budgetId: near, startDate: "2026-03-01", endDate: "2026-03-31", budgetAmount: "1000.00", currency: "ZMW", version: 3 });
    await changeZone("America/New_York");
    const recorded = await periods();

    await fill();
    expect(await months(far)).toEqual(["2026-02-01", "2026-02-01"]);
    expect(await months(near)).toEqual([null, null]);
    expect(await periods()).toEqual(recorded);
    // The far budget carries a whole February; the near one is set aside alone.
    const march = await progress(3);
    expect(march.data).toEqual([expect.objectContaining({ id: far, remaining: zmw("2000.00") })]);
    expect(march.meta.unavailableBudgets).toEqual([expect.objectContaining({ id: near,
      reason: expect.objectContaining({ code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE" }) })]);

    // An ordinary edit writes its own month and infers nothing about the past.
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-04-10T12:00:00Z"));
    await owner(request(app).put(`/api/budgets/${near}`)).send({ amount: zmw("1200.00") }).expect(200);
    clock.mockRestore();
    expect(await months(near)).toEqual([null, "2026-04-01"]);
    expect(await periods()).toEqual(recorded);
    expect((await progress(4)).data.map((row: { id: string }) => row.id)).toEqual([far]);

    // A limit the member records for February settles its first month:
    // (900 - 100) + (1000 - 50) = 1750 into April's 1200.
    await owner(request(app).put(`/api/budgets/forecast/${near}`)).send({ year: 2026, month: 2, amount: zmw("900.00") }).expect(200);
    const april = await progress(4);
    expect(april.meta.unavailableBudgets).toEqual([]);
    expect(april.data).toContainEqual(expect.objectContaining({ id: near, remaining: zmw("2950.00") }));
  });
});
