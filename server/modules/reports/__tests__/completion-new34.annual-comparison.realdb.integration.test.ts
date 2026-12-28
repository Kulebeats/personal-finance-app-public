import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
import { netWorthSnapshots, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

async function annual(actor: SignedHousehold, includePending: boolean): Promise<ReportsAnnualResponse> {
  const response = await request(actor.app).get("/api/reports/annual").set(actor.headers)
    .query({ year: 2026, compareYear: 2025, scope: "household", includePending }).expect(200);
  return response.body.data;
}

describe("NEW-34 the annual report's comparison with last year", () => {
  it("says when last year has nothing to compare with, and counts the same rows in both years", async () => {
    const actor = await createSignedHousehold("new34-annual-comparison", "ZMW");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-29T12:00:00Z"));
    try {
      const accountId = await insertAccount(actor);
      const income = (date: string, amount: string, isPending = false) => ({
        date, amount, isPending, householdId: actor.householdId, ownerUserId: actor.userId, accountId,
        name: "Synthetic comparison income", type: "income" as const, currency: "ZMW",
      });
      await db.insert(transactions).values([income("2026-02-10", "150.00"), income("2026-02-11", "50.00", true)]);

      // Before the fix an empty last year read as "no change", net worth included.
      const first = await annual(actor, false);
      expect(first.comparison).toMatchObject({ incomeChangePct: 0, netWorthChangePct: 0 });
      expect(first.comparison?.noBasis).toEqual(
        ["income", "expenses", "savingsContributions", "netSavings", "debtPaid", "netWorth"]);

      await db.insert(transactions).values([income("2025-03-10", "100.00"), income("2025-03-11", "100.00", true)]);
      const capture = (date: string, netWorth: string, totalAssets: string, totalLiabilities: string) => ({
        date, netWorth, totalAssets, totalLiabilities, householdId: actor.householdId, currency: "ZMW",
      });
      await db.insert(netWorthSnapshots).values([
        capture("2025-12-31", "-100.00", "0.00", "100.00"), capture("2026-08-31", "-50.00", "0.00", "50.00"),
      ]);

      const booked = await annual(actor, false);
      expect(booked.comparison).toMatchObject({ incomeChangePct: 50, netWorthChangePct: 50 }); // owing less is a rise
      expect(booked.comparison?.noBasis).toEqual(["expenses", "debtPaid"]); // savings are income less expenses

      const withPending = await annual(actor, true);
      expect(withPending.totals.income.amount).toBe("200.00");
      expect(withPending.comparison?.incomeChangePct).toBe(0);
      expect(withPending.breakdown.income.map(({ value }) => value.amount)).toEqual(["200.00"]);
    } finally {
      clock.mockRestore();
      await actor.cleanup();
    }
  }, 30_000);
});
