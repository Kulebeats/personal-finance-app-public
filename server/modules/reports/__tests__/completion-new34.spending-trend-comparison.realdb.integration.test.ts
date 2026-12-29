import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReportsSpendingTrendResponse } from "@shared/reports";
import { householdFxRateOverrides, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

const money = (amount: string) => ({ amount, currency: "ZMW" });

/** Every posting has its own amount, so a day placed in the wrong bucket changes the figure. */
const POSTINGS = {
  "2023-02-28": "7.00", "2023-03-01": "900.00",
  "2024-01-31": "800.00", "2024-02-29": "11.00", "2024-03-01": "13.00",
  "2025-02-10": "100.00", "2025-03-10": "200.00",
  "2025-12-29": "700.00", "2025-12-30": "1.10", "2026-01-04": "3.30", "2026-01-29": "5.50", "2026-01-30": "20.20",
  "2026-01-31": "40.40", "2026-02-01": "17.00", "2026-02-28": "19.00",
  "2026-03-02": "50.00", "2026-04-02": "60.00",
};

describe("NEW-34 signed spending trend comparison", () => {
  let owner: SignedHousehold;

  beforeAll(async () => {
    owner = await createSignedHousehold("new34-trend-comparison", "ZMW");
    const accountId = await insertAccount(owner);
    await db.insert(transactions).values(Object.entries(POSTINGS).map(([date, amount]) => ({
      householdId: owner.householdId, ownerUserId: owner.userId, accountId, type: "expense" as const,
      currency: "ZMW", name: "Synthetic trend expense", date, amount,
    })));
  }, 30_000);
  afterAll(() => owner?.cleanup());

  async function trend(query: Record<string, string>, actor = owner): Promise<ReportsSpendingTrendResponse> {
    const response = await request(actor.app).get("/api/reports/spending/trend").set(actor.headers)
      .query({ scope: "household", ...query }).expect(200);
    return response.body.data;
  }
  const shown = (report: ReportsSpendingTrendResponse, dates: string[]) => report.series
    .filter(({ date }) => dates.includes(date)).map(({ date, current, previous }) => [date, current, previous]);

  it("places the days before a two-month range in its months without dropping any", async () => {
    // 61 days before 1 March: 30 December to 28 February, which touch three months.
    const report = await trend({ from: "2026-03-01", to: "2026-04-30", interval: "month", compare: "previous_period" });

    expect(report.series).toEqual([
      { date: "2026-03-01", current: money("50.00"), previous: money("9.90") },
      { date: "2026-04-01", current: money("60.00"), previous: money("96.60") },
    ]);
    expect(report.totals).toMatchObject({ current: money("110.00"), previous: money("106.50"), changePct: 3.29 });
  });

  it("lines up each day of a daily range with the same day of the period before", async () => {
    // 4 to 31 January stand before 1 to 28 February.
    const report = await trend({ from: "2026-02-01", to: "2026-02-28", interval: "day", compare: "previous_period" });

    expect(shown(report, ["2026-02-01", "2026-02-02", "2026-02-26", "2026-02-28"])).toEqual([
      ["2026-02-01", money("17.00"), money("3.30")],
      ["2026-02-02", money("0.00"), money("0.00")],
      ["2026-02-26", money("0.00"), money("5.50")],
      ["2026-02-28", money("19.00"), money("40.40")],
    ]);
    expect(report.totals.previous).toEqual(money("69.40"));
  });

  it("compares the same dates a year earlier across a leap day", async () => {
    const report = await trend({ from: "2025-02-01", to: "2025-03-31", interval: "month", compare: "previous_year" });
    expect(report.series).toEqual([
      { date: "2025-02-01", current: money("100.00"), previous: money("11.00") },
      { date: "2025-03-01", current: money("200.00"), previous: money("13.00") },
    ]);
    expect(report.totals.previous).toEqual(money("24.00"));

    const leapDay = await trend({ from: "2024-02-29", to: "2024-02-29", interval: "day", compare: "previous_year" });
    expect(leapDay.series).toEqual([{ date: "2024-02-29", current: money("11.00"), previous: money("7.00") }]);
  });

  it("rounds an earlier bucket once, like the current one", async () => {
    const actor = await createSignedHousehold("new34-trend-rounding", "ZMW");
    try {
      const accountId = await insertAccount(actor, { currency: "USD" });
      await db.insert(householdFxRateOverrides).values({
        householdId: actor.householdId, actorUserId: actor.userId, fromCurrency: "USD", toCurrency: "ZMW",
        rate: "25.004", effectiveDate: "2026-01-01", validThrough: "2026-03-01",
      });
      const days = ["2026-01-10", "2026-01-20", "2026-01-21", "2026-01-23", "2026-02-04", "2026-02-06", "2026-02-10", "2026-02-20"];
      await db.insert(transactions).values(days.map(date => ({
        householdId: actor.householdId, ownerUserId: actor.userId, accountId, type: "expense" as const,
        currency: "USD", name: "Synthetic USD expense", date, amount: "1.00",
      })));

      // Four dollars each side: 100.016, never four days of 25.00.
      const month = await trend({ from: "2026-02-01", to: "2026-02-28", interval: "month", compare: "previous_period" }, actor);
      expect(month.series).toEqual([{ date: "2026-02-01", current: money("100.02"), previous: money("100.02") }]);
      expect(month.totals).toMatchObject({ current: money("100.02"), previous: money("100.02"), changePct: 0 });

      // Wednesday to Tuesday: the first and last weeks are partial, and so are the ones they are compared with.
      const weeks = await trend({ from: "2026-02-04", to: "2026-02-17", interval: "week", compare: "previous_period" }, actor);
      expect(weeks.series).toEqual([
        { date: "2026-02-02", current: money("50.01"), previous: money("50.01") },
        { date: "2026-02-09", current: money("25.00"), previous: money("0.00") },
        { date: "2026-02-16", current: money("0.00"), previous: money("0.00") },
      ]);
    } finally {
      await actor.cleanup(async () => {
        await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.householdId, actor.householdId));
      });
    }
  }, 30_000);

  it("sends no earlier figures when nothing is compared", async () => {
    const report = await trend({ from: "2026-03-01", to: "2026-03-31", interval: "month", compare: "none" });
    expect(report.series).toEqual([{ date: "2026-03-01", current: money("50.00") }]);
    expect(report.totals.previous).toBeUndefined();
  });
});
