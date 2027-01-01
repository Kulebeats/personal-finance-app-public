import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse, ReportsDebtResponse } from "@shared/reports";
import { households, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { AnalyticsCache, analyticsCache } from "../../../services/AnalyticsCache";
import { calendarClock } from "../../../services/householdCalendarToday";

type AnnualResult = ReportsAnnualResponse & { generatedAt: string };

const money = (amount: string) => ({ amount, currency: "ZMW" });

function annual(actor: SignedHousehold, year: number) {
  return request(actor.app).get("/api/reports/annual").set(actor.headers).query({
    year, scope: "household", includePending: false, includeTransfers: false, timezone: "America/Los_Angeles",
  });
}

describe("NEW-15/34 signed annual report at the household month boundary", () => {
  it("recomputes the same signed GET at Lusaka midnight even with an older cache entry", async () => {
    const actor = await createSignedHousehold("new34-annual-month", "ZMW");
    try {
      await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
      const accountId = await insertAccount(actor);
      await db.insert(transactions).values({
        householdId: actor.householdId, ownerUserId: actor.userId, accountId,
        date: "2026-02-10", name: "Synthetic February income", type: "income", amount: "1200.00", currency: "ZMW",
      });

      const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-04-30T21:59:59.999Z"));
      let warmEntry: { data: AnnualResult; generatedAt: string } | undefined;
      const annualKeyPrefix = ["analytics", "annual", actor.householdId, actor.userId, ""].join(":");
      const assertCurrent = vi.fn();
      const getJson = vi.fn((key: string) => key.startsWith(annualKeyPrefix) ? warmEntry ?? null : null);
      const setJson = vi.fn(async () => {});
      // The mounted service calls the real cache implementation with an in-memory backend.
      const cache = new AnalyticsCache({
        assertCurrent,
        async getJson<T>(key: string): Promise<T | null> {
          return getJson(key) as T | null;
        },
        setJson,
        invalidate: async () => 0,
      });
      const cacheBinding = vi.spyOn(analyticsCache, "getOrCompute").mockImplementation(cache.getOrCompute.bind(cache));
      try {
        const beforeResponse = await annual(actor, 2026).expect(200);
        expect(beforeResponse.body.success).toBe(true);
        const before: AnnualResult = beforeResponse.body.data;
        expect(before.monthsInRange).toBe(4);
        expect(before.elapsedMonths).toBe(4);
        expect(before.totals.income).toEqual(money("1200.00"));
        expect(Number(before.totals.income.amount) / before.monthsInRange).toBe(300);
        expect(typeof before.generatedAt).toBe("string");
        warmEntry = { data: before, generatedAt: before.generatedAt };

        clock.mockReturnValue(new Date("2026-04-30T22:00:00.000Z"));
        const afterResponse = await annual(actor, 2026).expect(200);
        expect(afterResponse.body.success).toBe(true);
        const after: AnnualResult = afterResponse.body.data;
        expect(after.monthsInRange).toBe(5);
        expect(after.elapsedMonths).toBe(5);
        expect(after.totals.income).toEqual(before.totals.income);
        expect(Number(after.totals.income.amount) / after.monthsInRange).toBe(240);
        expect(after.monthly).toHaveLength(12);
        expect(after.monthly[4]).toMatchObject({ periodStart: "2026-05-01", income: money("0.00") });
        expect(assertCurrent).toHaveBeenCalledTimes(4);
        expect(getJson).not.toHaveBeenCalled();
        expect(setJson).not.toHaveBeenCalled();

        warmEntry = undefined;
        const futureResponse = await annual(actor, 2027).expect(200);
        expect(futureResponse.body.success).toBe(true);
        expect(futureResponse.body.data).toMatchObject({
          year: 2027, monthsInRange: 1, elapsedMonths: 0, totals: { income: money("0.00"), avgMonthlyNetWorthChange: money("0.00") },
        });
        expect(futureResponse.body.data.monthly).toHaveLength(12);

        const yearRange = { from: "2026-01-01", to: "2026-12-31" };
        const yearStarts = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-01`);
        const expectDebt = async (from: string, to: string, elapsedMonths: number, periodStarts: string[]) => {
          const { body } = await request(actor.app).get("/api/reports/debt").set(actor.headers)
            .query({ from, to, scope: "household", timezone: "America/Los_Angeles" }).expect(200);
          expect(body.success).toBe(true);
          const debt: ReportsDebtResponse = body.data;
          expect(debt.range).toEqual({ from, to, currency: "ZMW" });
          expect(debt.elapsedMonths).toBe(elapsedMonths);
          expect(debt.paymentTrend).toEqual(periodStarts.map(periodStart => ({
            period: expect.any(String), periodStart, amount: money("0.00"),
          })));
        };
        await expectDebt(yearRange.from, yearRange.to, 5, yearStarts);
        // May's bucket starts on the 1st, but the selected days do not start until the 15th.
        const partialStarts = yearStarts.slice(4, 7);
        await expectDebt("2026-05-15", "2026-07-02", 0, partialStarts);
        clock.mockReturnValue(new Date("2026-05-14T22:00:00.000Z"));
        await expectDebt("2026-05-15", "2026-07-02", 1, partialStarts);

        clock.mockReturnValue(new Date("2026-12-31T22:00:00.000Z"));
        const finishedResponse = await annual(actor, 2026).expect(200);
        expect(finishedResponse.body.data).toMatchObject({ year: 2026, monthsInRange: 12, elapsedMonths: 12 });
        await expectDebt(yearRange.from, yearRange.to, 12, yearStarts);
      } finally {
        cacheBinding.mockRestore();
        clock.mockRestore();
      }
    } finally {
      await actor.cleanup();
    }
  }, 30_000);
});
