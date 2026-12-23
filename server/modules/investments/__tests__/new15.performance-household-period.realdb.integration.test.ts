import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountBalanceSnapshots, households } from "@shared/schema";
import type { PerformanceDataPoint } from "@shared/investment-performance";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import type { TimeFrame } from "../../../services/InvestmentPerformanceService";

const routes = ["/api/investments/performance", "/api/investments/analytics/performance"] as const;

let fixture: SignedHousehold;
let accountId: string;

async function setZone(timeZone: string | null) {
  await db.update(households).set({ timeZone }).where(eq(households.id, fixture.householdId));
}

async function seed(points: readonly (readonly [date: string, balance: string])[]) {
  await db.delete(accountBalanceSnapshots).where(eq(accountBalanceSnapshots.accountId, accountId));
  await db.insert(accountBalanceSnapshots).values(points.map(([date, balance]) => ({ accountId, date, balance })));
}

function read(route: string, timeframe: TimeFrame) {
  return request(fixture.app).get(route).query({ timeframe }).set(fixture.headers);
}

async function series(route: string, timeframe: TimeFrame) {
  const response = await read(route, timeframe).expect(200);
  const rows: PerformanceDataPoint[] = Array.isArray(response.body) ? response.body : response.body.data;
  return rows.map(({ date, value }) => ({ date, value }));
}

const point = (date: string, amount: string) => ({ date, value: { amount, currency: "ZMW" } });

describe("NEW-15 investment performance uses household calendar periods", () => {
  beforeAll(async () => {
    fixture = await createSignedHousehold("new15-performance-period", "ZMW");
    accountId = await insertAccount(fixture, { type: "investment" });
  }, 30_000);

  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { if (fixture) await fixture.cleanup(); });

  it.each(routes)("uses the household year at the same instant on %s", async route => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2027-12-31T22:30:00Z"));
    await seed([["2027-12-31", "100.00"], ["2028-01-01", "120.00"]]);
    const previous = point("2027-12-31", "100.00");
    const current = point("2028-01-01", "120.00");

    await setZone("Africa/Lusaka");
    expect(await series(route, "YTD")).toEqual([current]);

    await setZone("America/Los_Angeles");
    expect(await series(route, "YTD")).toEqual([previous, current]);

    await setZone(null);
    expect(await series(route, "YTD")).toEqual([previous, current]);
    const stored = await db.select({ date: accountBalanceSnapshots.date, balance: accountBalanceSnapshots.balance })
      .from(accountBalanceSnapshots).where(eq(accountBalanceSnapshots.accountId, accountId))
      .orderBy(accountBalanceSnapshots.date);
    expect(stored).toEqual([{ date: previous.date, balance: "100.00" }, { date: current.date, balance: "120.00" }]);
  });

  it.each(routes)("changes the one-month lookback at household midnight on %s", async route => {
    await setZone("Africa/Lusaka");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2028-03-31T21:59:59Z"));
    await seed([["2028-02-28", "90.00"], ["2028-02-29", "100.00"], ["2028-03-01", "120.00"]]);
    const leapDay = point("2028-02-29", "100.00");
    const march = point("2028-03-01", "120.00");

    expect(await series(route, "1M")).toEqual([leapDay, march]);
    clock.mockReturnValue(new Date("2028-03-31T22:00:00Z"));
    expect(await series(route, "1M")).toEqual([march]);
  });

  it.each(routes)("preserves clamped three-month and one-year lookbacks on %s", async route => {
    await setZone("Africa/Lusaka");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2028-05-31T18:00:00Z"));
    await seed([["2027-02-27", "80.00"], ["2027-02-28", "90.00"],
      ["2028-02-28", "110.00"], ["2028-02-29", "120.00"]]);
    const priorFebruaryEnd = point("2027-02-28", "90.00");
    const february28 = point("2028-02-28", "110.00");
    const leapDay = point("2028-02-29", "120.00");

    expect(await series(route, "3M")).toEqual([leapDay]);
    clock.mockReturnValue(new Date("2028-02-28T22:30:00Z"));
    expect(await series(route, "1Y")).toEqual([priorFebruaryEnd, february28, leapDay]);
  });

  it.each(routes)("reports the existing calendar error for a dated range and still supports ALL on %s", async route => {
    await setZone("Invalid/Legacy_Zone");
    await seed([["1969-12-31", "90.00"], ["1970-01-01", "100.00"], ["1970-01-02", "120.00"]]);

    const unavailable = await read(route, "YTD").expect(422);
    expect(unavailable.body.error.code).toBe("HOUSEHOLD_CALENDAR_UNAVAILABLE");
    expect(await series(route, "ALL")).toEqual([point("1970-01-01", "100.00"), point("1970-01-02", "120.00")]);
  });
});
