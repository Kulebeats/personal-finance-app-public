import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import type { ReportsForecastResponse } from "@shared/reports";
import { households } from "@shared/schema";
import { createSignedHousehold, insertAccount } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { seedLegacyCashCapture } from "../../../testing/fixtures/legacy-cash-capture";

// Net worth grows by 200 a month. October was never captured, and January has a capture on most days.
const captures = [
  ["2025-08-31", "9000.00"], // Before the window
  ["2025-09-30", "600.00"],
  ["2025-11-30", "1000.00"],
  ["2025-12-31", "1200.00"],
  ["2026-01-01", "7000.00"], // Overtaken by the month's last capture
  ["2026-01-02", "8000.00"],
  ["2026-01-30", "9000.00"],
  ["2026-01-31", "1400.00"],
  ["2026-02-14", "1500.00"], // Half way through February
] as const;

it("NEW-34 projects signed net worth by calendar month, however often it was captured", async () => {
  const actor = await createSignedHousehold("new34-net-worth-forecast", "ZMW");
  const clock = vi.spyOn(calendarClock, "now");
  try {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
    const accountId = await insertAccount(actor);
    for (const [date, balance] of captures) await seedLegacyCashCapture(actor.householdId, date, { accountId, balance });

    const forecast = async (now: string, baselineMonths: number): Promise<ReportsForecastResponse> => {
      clock.mockReturnValue(new Date(now));
      const response = await request(actor.app).get("/api/reports/forecast").set(actor.headers)
        .query({ metric: "net-worth", baselineMonths, projectionMonths: 2, scope: "household" }).expect(200);
      return response.body.data;
    };
    const expectLine = (data: ReportsForecastResponse, months: number, projected: Array<[string, number]>) => {
      expect(data.baseline.months).toBe(months);
      expect(data.baseline.trend).toBeCloseTo(200);
      expect(data.projection.map(({ month }) => month)).toEqual(projected.map(([month]) => month));
      data.projection.forEach((point, i) => {
        expect(point.predicted).toBeCloseTo(projected[i][1]);
        expect(point.lowerBound).toBeCloseTo(projected[i][1]);
        expect(point.upperBound).toBeCloseTo(projected[i][1]);
      });
    };

    expectLine(await forecast("2026-01-31T10:00:00Z", 5), 4, [["2026-02", 1600], ["2026-03", 1800]]);
    expectLine(await forecast("2026-02-14T10:00:00Z", 6), 5, [["2026-03", 1800], ["2026-04", 2000]]);
  } finally {
    clock.mockRestore();
    await actor.cleanup();
  }
}, 30_000);
