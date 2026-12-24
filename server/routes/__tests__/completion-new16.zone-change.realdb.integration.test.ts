// NEW-16: a budget stores the household month it was created in and the month
// its limit took effect, so an owner changing the household time zone later
// cannot move either one. Every write and read is signed HTTP; only the instant
// of a budget write is pinned, through the household calendar clock.
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdPreferences, households, transactions } from "@shared/schema";
import { db, pool } from "../../db";
import { calendarClock } from "../../services/householdCalendarToday";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const LUSAKA = "Africa/Lusaka", NEW_YORK = "America/New_York";
/** 00:30 on 1 March in Lusaka, still 28 February in UTC and New York. */
const LUSAKA_MARCH = "2026-02-28T22:30:00Z";
/** 1 March in UTC and Lusaka, still 28 February in New York. */
const NEW_YORK_FEBRUARY = "2026-03-01T00:30:00Z";
const group = randomUUID(), category = randomUUID();
const zmw = (amount: string) => ({ amount, currency: "ZMW" });

const owner = (call: request.Test) => {
  const actor = actors.get("owner")!;
  return call.set("Cookie", actor.cookie).set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
};
const changeZone = (timeZone: string) => owner(request(app).put("/api/investments/calendar")).send({ timeZone }).expect(200);
async function at<T>(instant: string, run: () => Promise<T>): Promise<T> {
  const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date(instant));
  try { return await run(); } finally { clock.mockRestore(); }
}
const create = (instant: string, extra: Record<string, unknown> = {}) => at(instant, async () => (await owner(request(app).post("/api/budgets"))
  .send({ name: "NEW-16 zone budget", categoryId: category, amount: zmw("1000.00"), period: "monthly", rolloverEnabled: true, ...extra }).expect(201)).body.data);
const update = (id: string, instant: string, patch: Record<string, unknown>) => at(instant, async () =>
  (await owner(request(app).put(`/api/budgets/${id}`)).send(patch).expect(200)).body.data);
const progress = async (month: number) =>
  (await owner(request(app).get("/api/budgets/progress").query({ year: 2026, month })).expect(200)).body;
const stored = async (id: string) => (await db.select().from(budgets).where(eq(budgets.id, id)))[0];
const saved = async (id: string) => (await db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, id)).orderBy(asc(budgetPeriods.startDate)))
  .map(row => [row.startDate, row.budgetAmount]);

async function clean() {
  await db.delete(transactions).where(eq(transactions.householdId, a));
  await db.delete(budgets).where(eq(budgets.householdId, a));
  await db.delete(categories).where(eq(categories.householdId, a));
  await db.delete(categoryGroups).where(eq(categoryGroups.householdId, a));
  await db.delete(auditLogs).where(eq(auditLogs.householdId, a));
  await db.delete(householdPreferences).where(eq(householdPreferences.householdId, a));
  await db.update(households).set({ timeZone: null }).where(eq(households.id, a));
}

describe("NEW-16 a household time zone change moves no budget month", () => {
  beforeAll(async () => { await start(); await resetAccountsAndMembership(); }, 60_000);
  beforeEach(async () => {
    await clean();
    await db.insert(householdPreferences).values({ householdId: a, autoRolloverBudget: true, rolloverPercentage: 100 });
    await db.insert(categoryGroups).values({ id: group, householdId: a, name: "NEW-16 zone", type: "expenses", budgetMode: "by_category", displayOrder: 0 });
    await db.insert(categories).values({ id: category, householdId: a, groupId: group, name: "NEW-16 zone groceries", includeInBudget: true, displayOrder: 0 });
    await db.insert(transactions).values([["2026-02-09", "100.00"], ["2026-03-09", "50.00"]].map(([date, amount]) => ({
      householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("owner")!.id, categoryId: category, date,
      name: "NEW-16 zone expense", amount, currency: "ZMW", type: "expense" as const, source: "manual" as const, isPending: false, isPrivate: false })));
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await clean(); await stop(); });

  it("keeps a budget created on 1 March in Lusaka a March budget after a change to New York, and through a later limit edit", async () => {
    await changeZone(LUSAKA);
    const created = await create(LUSAKA_MARCH);
    expect(created).not.toHaveProperty("createdMonth");
    expect(created).not.toHaveProperty("limitSinceMonth");
    const row = await stored(created.id);
    expect(row).toMatchObject({ createdMonth: "2026-03-01", limitSinceMonth: "2026-03-01", createdAt: new Date(LUSAKA_MARCH), updatedAt: new Date(LUSAKA_MARCH) });
    const before = await progress(3);
    expect(before.data).toEqual([expect.objectContaining({ id: created.id, remaining: zmw("950.00") })]);
    expect(before.data[0]).not.toHaveProperty("createdMonth");
    expect(before.data[0]).not.toHaveProperty("limitSinceMonth");

    await changeZone(NEW_YORK);
    expect(await stored(created.id)).toEqual(row);
    expect(await progress(3)).toEqual(before);

    await update(created.id, "2026-04-10T12:00:00Z", { amount: zmw("1200.00") });
    expect(await stored(created.id)).toMatchObject({ createdMonth: "2026-03-01", limitSinceMonth: "2026-04-01" });
    expect(await saved(created.id)).toEqual([["2026-03-01", "1000.00"]]);
    expect(await progress(3)).toMatchObject({ data: [{ id: created.id, remaining: zmw("950.00") }] });
    expect((await progress(4)).data).toEqual([expect.objectContaining({ id: created.id, remaining: zmw("2150.00") })]);
  });

  it("keeps a budget created on 28 February in New York a February budget after a change to Lusaka", async () => {
    await changeZone(NEW_YORK);
    const { id } = await create(NEW_YORK_FEBRUARY);
    expect(await stored(id)).toMatchObject({ createdMonth: "2026-02-01", limitSinceMonth: "2026-02-01" });
    const before = await progress(3);
    // (1000 - 100) from February, then 1000 - 50.
    expect(before.data).toEqual([expect.objectContaining({ id, remaining: zmw("1850.00") })]);
    await changeZone(LUSAKA);
    expect(await progress(3)).toEqual(before);
  });

  it("never takes a month near a month end from the timestamps of a row without stored months", async () => {
    const id = randomUUID();
    await db.insert(budgets).values({ id, householdId: a, categoryId: category, name: "NEW-16 legacy budget", amount: "1000.00", currency: "ZMW",
      period: "monthly", rolloverEnabled: true, createdAt: new Date(LUSAKA_MARCH), updatedAt: new Date(LUSAKA_MARCH) });
    for (const zone of [LUSAKA, NEW_YORK]) {
      await changeZone(zone);
      const march = await progress(3);
      expect(march.data).toEqual([]);
      expect(march.meta.unavailableBudgets).toEqual([expect.objectContaining({ id,
        reason: expect.objectContaining({ code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE" }) })]);
    }
    // Its first month does not matter with rollover off.
    await update(id, "2026-04-10T12:00:00Z", { name: "NEW-16 legacy renamed", rolloverEnabled: false });
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id, remaining: zmw("950.00") })]);
    expect(await stored(id)).toMatchObject({ createdMonth: null, limitSinceMonth: null });
  });

  it.each(["ordinary", "flexible"])("makes a new %s budget wait for a zone change in progress and use the new zone", async kind => {
    await changeZone(LUSAKA);
    // The calendar route's own order: household FOR UPDATE, then the new zone.
    const calendar = await pool.connect();
    try {
      await calendar.query("BEGIN");
      const pid = (await calendar.query("select pg_backend_pid() as pid")).rows[0].pid;
      await calendar.query("select id from households where id=$1 for update", [a]);
      await calendar.query("update households set time_zone=$2 where id=$1", [a, NEW_YORK]);
      const id = await at(LUSAKA_MARCH, async () => {
        const pending = (kind === "ordinary"
          ? owner(request(app).post("/api/budgets")).send({ name: "NEW-16 raced", categoryId: category, amount: zmw("1000.00"), period: "monthly" })
          : owner(request(app).post("/api/budgets/flex")).send({})).then(response => response);
        let isWaiting = false;
        for (let tries = 0; tries < 100 && !isWaiting; tries++) {
          isWaiting = (await pool.query("select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid])).rows.length > 0;
          if (!isWaiting) await new Promise(resolve => setTimeout(resolve, 50));
        }
        expect(isWaiting).toBe(true);
        await calendar.query("COMMIT");
        const response = await pending;
        expect(response.status).toBe(kind === "ordinary" ? 201 : 200);
        return response.body.data.id as string;
      });
      // 22:30Z on 28 February is March in Lusaka and February in New York.
      expect(await stored(id)).toMatchObject({ createdMonth: "2026-02-01", limitSinceMonth: "2026-02-01" });
    } finally {
      await calendar.query("ROLLBACK").catch(() => undefined);
      calendar.release();
    }
  });

  it("starts the limit again for a pause, not for a rename or a new starting amount", async () => {
    const { id } = await create("2026-02-05T12:00:00Z");
    await update(id, "2026-03-10T12:00:00Z", { name: "NEW-16 renamed", rolloverAmount: zmw("25.00"), isActive: true });
    expect(await stored(id)).toMatchObject({ limitSinceMonth: "2026-02-01" });
    // 25 + (1000 - 100) from February, then 1000 - 50.
    expect((await progress(3)).data).toEqual([expect.objectContaining({ id, remaining: zmw("1875.00") })]);

    await update(id, "2026-03-11T12:00:00Z", { isActive: false });
    await update(id, "2026-03-12T12:00:00Z", { isActive: true });
    expect(await stored(id)).toMatchObject({ createdMonth: "2026-02-01", limitSinceMonth: "2026-03-01" });
    const paused = await progress(3);
    expect(paused.data).toEqual([]);
    expect(paused.meta.unavailableBudgets).toEqual([expect.objectContaining({ id,
      reason: expect.objectContaining({ code: "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE" }) })]);
  });

  it("stores the months for a flexible budget, and no limit month for a month-only one", async () => {
    await changeZone(LUSAKA);
    const flex = await at(LUSAKA_MARCH, async () => (await owner(request(app).post("/api/budgets/flex")).send({}).expect(200)).body.data);
    expect(flex).not.toHaveProperty("createdMonth");
    expect(await stored(flex.id)).toMatchObject({ createdMonth: "2026-03-01", limitSinceMonth: "2026-03-01" });

    const monthOnly = await create(LUSAKA_MARCH, { onlyFor: { year: 2026, month: 3 } });
    expect(await stored(monthOnly.id)).toMatchObject({ amount: null, createdMonth: "2026-03-01", limitSinceMonth: null });
    await update(monthOnly.id, "2026-04-10T12:00:00Z", { amount: zmw("700.00") });
    expect(await stored(monthOnly.id)).toMatchObject({ amount: "700.00", createdMonth: "2026-03-01", limitSinceMonth: "2026-04-01" });
  });
});
