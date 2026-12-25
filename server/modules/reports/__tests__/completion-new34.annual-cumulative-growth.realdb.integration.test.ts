import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
import { households, netWorthSnapshots, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

const money = (amount: string) => ({ amount, currency: "ZMW" });

async function annual(actor: SignedHousehold): Promise<ReportsAnnualResponse> {
  const response = await request(actor.app).get("/api/reports/annual").set(actor.headers).query({
    year: 2026, scope: "household", includePending: false, includeTransfers: false,
    timezone: "America/Los_Angeles",
  }).expect(200);
  expect(response.body.success).toBe(true);
  return response.body.data;
}

it("projects latest annual captures and only reports changes between adjacent months", async () => {
  const actor = await createSignedHousehold("new34-annual-growth", "ZMW");
  try {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
    const accountId = await insertAccount(actor);
    await db.insert(transactions).values([
      { date: "2026-01-18", amount: "25.00" },
      { date: "2026-03-08", amount: "15.00" },
    ].map((row) => ({
      ...row, householdId: actor.householdId, ownerUserId: actor.userId, accountId,
      name: "Synthetic growth income", type: "income" as const, currency: "ZMW",
    })));

    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-29T21:30:00Z"));
    try {
      const noCaptures = await annual(actor);
      expect(noCaptures.totals.netWorth).toEqual(money("100.00"));
      expect(noCaptures.monthly.map((month) => month.capturedNetWorthChange)).toEqual(Array(12).fill(null));
      expect(noCaptures.cumulativeSeries.find(({ id }) => id === "NetWorth")?.data).toEqual([]);

      // Prior December, duplicate month captures, and gaps in February and June.
      await db.insert(netWorthSnapshots).values([
        { date: "2025-12-31", netWorth: "50.00" },
        { date: "2026-03-31", netWorth: "0.00" },
        { date: "2026-01-31", netWorth: "100.00" },
        { date: "2026-01-07", netWorth: "70.00" },
        { date: "2026-03-04", netWorth: "325.00" },
        { date: "2026-04-30", netWorth: "0.00" },
        { date: "2026-05-31", netWorth: "-30.00" },
        { date: "2026-07-31", netWorth: "140.00" },
        { date: "2026-08-31", netWorth: "190.00" },
        { date: "2026-09-27", netWorth: "205.00" },
      ].map((row) => ({
        ...row, householdId: actor.householdId, currency: "ZMW",
        totalAssets: row.date === "2026-05-31" ? "0.00" : row.netWorth,
        totalLiabilities: row.date === "2026-05-31" ? "30.00" : "0.00",
      })));

      const report = await annual(actor);
      expect(report.monthly.slice(0, 3).map(({ month, periodStart }) => ({ month, periodStart }))).toEqual([
        { month: "Jan 2026", periodStart: "2026-01-01" },
        { month: "Feb 2026", periodStart: "2026-02-01" },
        { month: "Mar 2026", periodStart: "2026-03-01" },
      ]);
      expect(report.cumulativeSeries.find(({ id }) => id === "NetWorth")?.data).toEqual([
        { x: "Jan 2026", y: money("100.00") },
        { x: "Mar 2026", y: money("0.00") },
        { x: "Apr 2026", y: money("0.00") },
        { x: "May 2026", y: money("-30.00") },
        { x: "Jul 2026", y: money("140.00") },
        { x: "Aug 2026", y: money("190.00") },
        { x: "Sep 2026", y: money("205.00") },
      ]);
      // Tabs loaded before the captured change still read an amount in every month.
      for (const month of [...noCaptures.monthly, ...report.monthly]) {
        expect(month.netWorthChange).toEqual({ amount: expect.any(String), currency: "ZMW" });
      }
      expect(report.monthly.map((month) => [month.periodStart, month.capturedNetWorthChange])).toEqual([
        ["2026-01-01", null],
        ["2026-02-01", null],
        ["2026-03-01", null],
        ["2026-04-01", money("0.00")],
        ["2026-05-01", money("-30.00")],
        ["2026-06-01", null],
        ["2026-07-01", null],
        ["2026-08-01", money("50.00")],
        ["2026-09-01", money("15.00")],
        ["2026-10-01", null],
        ["2026-11-01", null],
        ["2026-12-01", null],
      ]);
      expect(report.totals).toMatchObject({
        income: money("40.00"),
        netWorth: money("205.00"),
        totalNetWorthChange: money("135.00"),
      });
      expect(report.cumulativeSeries.find(({ id }) => id === "Income")?.data.slice(0, 3)).toEqual([
        { x: "Jan 2026", y: money("25.00") },
        { x: "Feb 2026", y: money("25.00") },
        { x: "Mar 2026", y: money("40.00") },
      ]);
    } finally {
      clock.mockRestore();
    }
  } finally {
    await actor.cleanup();
  }
}, 30_000);
