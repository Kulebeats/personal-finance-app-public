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

it("projects the latest actual capture in each Annual Cumulative Growth month", async () => {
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

    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-03-31T21:30:00Z"));
    try {
      const noCaptures = await annual(actor);
      expect(noCaptures.totals.netWorth).toEqual(money("100.00"));
      expect(noCaptures.cumulativeSeries.find(({ id }) => id === "NetWorth")?.data).toEqual([]);

      // Spread across two months, with earlier captures that must not replace the latest actual value.
      await db.insert(netWorthSnapshots).values([
        { date: "2026-03-31", netWorth: "0.00" },
        { date: "2026-01-31", netWorth: "100.00" },
        { date: "2026-01-07", netWorth: "70.00" },
        { date: "2026-03-04", netWorth: "325.00" },
      ].map((row) => ({
        ...row, householdId: actor.householdId, currency: "ZMW",
        totalAssets: row.netWorth, totalLiabilities: "0.00",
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
      ]);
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
