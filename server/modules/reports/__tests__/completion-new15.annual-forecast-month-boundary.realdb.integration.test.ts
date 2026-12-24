import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsForecastResponse } from "@shared/reports";
import { households, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

function incomeForecast(actor: SignedHousehold) {
  return request(actor.app).get("/api/reports/forecast").set(actor.headers).query({
    metric: "income", baselineMonths: 2, projectionMonths: 3,
    scope: "household", includePending: false, timezone: "America/Los_Angeles",
  });
}

describe("NEW-15 signed Annual Forecast household calendar", () => {
  it("uses the clamped lookback and the first household month across Lusaka midnight", async () => {
    const actor = await createSignedHousehold("new15-annual-forecast", "ZMW");
    try {
      await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
      const accountId = await insertAccount(actor);
      const income = [
        ["2025-11-29", "9000.00"], // Before both lookbacks
        ["2025-11-30", "100.00"], // Clamped start for Jan 31 only
        ["2025-12-15", "200.00"],
        ["2026-01-15", "300.00"],
        ["2026-02-01", "700.00"], // Included from Feb 1 household midnight
        ["2026-02-02", "8000.00"], // After both cutoffs
      ];
      await db.insert(transactions).values(income.map(([date, amount]) => ({
        householdId: actor.householdId, ownerUserId: actor.userId, accountId,
        date, name: "Synthetic forecast income " + date, type: "income" as const, amount, currency: "ZMW",
      })));

      const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-01-31T21:59:59.999Z"));
      try {
        const before = await incomeForecast(actor).expect(200);
        expect(before.body.success).toBe(true);
        const beforeData: ReportsForecastResponse = before.body.data;
        expect(beforeData.baseline).toEqual({ months: 3, average: 200, trend: 100 });
        expect(beforeData.projection.map(({ month, predicted }) => ({ month, predicted }))).toEqual([
          { month: "2026-01", predicted: 400 },
          { month: "2026-02", predicted: 500 },
          { month: "2026-03", predicted: 600 },
        ]);

        clock.mockReturnValue(new Date("2026-01-31T22:00:00.000Z"));
        const after = await incomeForecast(actor).expect(200);
        expect(after.body.success).toBe(true);
        const afterData: ReportsForecastResponse = after.body.data;
        expect(afterData.baseline).toEqual({ months: 3, average: 400, trend: 250 });
        expect(afterData.projection.map(({ month, predicted }) => ({ month, predicted }))).toEqual([
          { month: "2026-02", predicted: 900 },
          { month: "2026-03", predicted: 1150 },
          { month: "2026-04", predicted: 1400 },
        ]);

        await db.update(households).set({ timeZone: "Invalid/Zone" }).where(eq(households.id, actor.householdId));
        const invalid = await incomeForecast(actor).expect(422);
        expect(invalid.body.error.code).toBe("HOUSEHOLD_CALENDAR_UNAVAILABLE");
        expect(invalid.body.data).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    } finally {
      await actor.cleanup();
    }
  }, 30_000);
});
