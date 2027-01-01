import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsForecastResponse } from "@shared/reports";
import { households, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

function incomeForecast(actor: SignedHousehold, baselineMonths = 2) {
  return request(actor.app).get("/api/reports/forecast").set(actor.headers).query({
    metric: "income", baselineMonths, projectionMonths: 3,
    scope: "household", includePending: false, timezone: "America/Los_Angeles",
  });
}

describe("NEW-15 signed Annual Forecast household calendar", () => {
  it("uses only full household months and moves them at Lusaka midnight", async () => {
    const actor = await createSignedHousehold("new15-annual-forecast", "ZMW");
    try {
      await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
      const accountId = await insertAccount(actor);
      const income = [
        ["2025-10-31", "9000.00"], // Before both windows
        ["2025-11-01", "60.00"], // November counts in full until the month turns
        ["2025-11-30", "40.00"],
        ["2025-12-15", "200.00"],
        ["2026-01-15", "300.00"], // January is the forecast's own month until it is over
        ["2026-01-31", "100.00"],
        ["2026-02-01", "7000.00"], // The first day of a month never stands for the month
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
        expect(beforeData.baseline).toEqual({ months: 2, average: 150, trend: 100 });
        expect(beforeData.projection.map(({ month, predicted }) => ({ month, predicted }))).toEqual([
          { month: "2026-01", predicted: 300 },
          { month: "2026-02", predicted: 400 },
          { month: "2026-03", predicted: 500 },
        ]);

        clock.mockReturnValue(new Date("2026-01-31T22:00:00.000Z"));
        const after = await incomeForecast(actor).expect(200);
        expect(after.body.success).toBe(true);
        const afterData: ReportsForecastResponse = after.body.data;
        expect(afterData.baseline).toEqual({ months: 2, average: 300, trend: 200 });
        expect(afterData.projection.map(({ month, predicted }) => ({ month, predicted }))).toEqual([
          { month: "2026-02", predicted: 600 },
          { month: "2026-03", predicted: 800 },
          { month: "2026-04", predicted: 1000 },
        ]);

        // One month of history repeats that month and claims no range around it.
        const single = await incomeForecast(actor, 1).expect(200);
        expect(single.body.data.baseline).toEqual({ months: 1, average: 400, trend: 0 });
        expect(single.body.data.projection[0]).toEqual({ month: "2026-02", predicted: 400, lowerBound: null, upperBound: null });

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
