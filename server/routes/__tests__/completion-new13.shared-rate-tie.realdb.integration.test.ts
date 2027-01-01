import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { fxRates, goals, householdFxRateOverrides, households } from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";
import { db } from "../../db";
import { calendarClock } from "../../services/householdCalendarToday";
import {
  cleanPriceFixture, createPriceFixture, password, seedPriceFixture, signed, type Actor,
} from "./completion-c3-06.price-confirmation.fixture";

const FOREIGN = "MUR";
const BASE = "ZMW";
const EARLIER_DAY = "1994-06-09";
const TIE_DAY = "1994-06-10";
const NEXT_DAY = "1994-06-11";

it("NEW-13: signed goal totals choose the lower shared rate ID after applying date and household scope", async () => {
  const app = await getTestApp();
  const fixture = createPriceFixture();
  const householdIds = [fixture.homeHouseholdId, fixture.otherHouseholdId];
  // The older and future rows deliberately have smaller IDs than both tied rows.
  const [futureId, earlierId, lowerId, higherId] = Array.from({ length: 4 }, () => randomUUID()).sort();
  const insertedRateIds: string[] = [];
  const pair = { fromCurrency: FOREIGN, toCurrency: BASE };
  const clock = vi.spyOn(calendarClock, "now");

  async function insertRates(rows: { id: string; date: string; rate: string }[]) {
    const inserted = await db.insert(fxRates).values(rows.map(row => ({ ...pair, ...row, source: "yahoo_finance" })))
      .returning({ id: fxRates.id });
    insertedRateIds.push(...inserted.map(row => row.id));
  }

  async function expectTotals(actor: Actor, saved: string, target: string) {
    const response = await signed(app, fixture, actor, "get", "/api/goals/summary").expect(200);
    expect(response.body.data.saveUp).toMatchObject({
      total: 1,
      excludedCount: 0,
      totalSaved: { amount: saved, currency: BASE },
      totalTarget: { amount: target, currency: BASE },
    });
  }

  try {
    await seedPriceFixture(fixture, app, await hashPassword(password));
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(inArray(households.id, householdIds));
    await db.insert(goals).values([fixture.home, fixture.other].map(actor => ({
      householdId: actor.householdId, createdBy: actor.id, name: "Synthetic NEW-13 savings goal",
      type: "save_up" as const, progressSource: "contributions" as const, currency: FOREIGN,
      currentAmount: "10.00", targetAmount: "40.00", startDate: EARLIER_DAY,
    })));

    // Require an unused historical window for this pair before inserting any shared rows.
    expect(await db.select({ id: fxRates.id }).from(fxRates).where(and(
      eq(fxRates.fromCurrency, FOREIGN), eq(fxRates.toCurrency, BASE),
      gte(fxRates.date, EARLIER_DAY), lte(fxRates.date, NEXT_DAY),
    ))).toEqual([]);
    await insertRates([
      { id: earlierId, date: EARLIER_DAY, rate: "1.2500" },
      { id: higherId, date: TIE_DAY, rate: "4.5000" },
      { id: futureId, date: NEXT_DAY, rate: "9.2500" },
    ]);

    clock.mockReturnValue(new Date("1994-06-09T23:00:00Z"));
    await expectTotals("home", "12.50", "50.00");
    clock.mockReturnValue(new Date("1994-06-10T23:00:00Z"));
    await expectTotals("home", "45.00", "180.00");

    // Adding a lower UUID on the same date changes what the signed caller sees.
    await insertRates([{ id: lowerId, date: TIE_DAY, rate: "2.5000" }]);
    await expectTotals("home", "25.00", "100.00");

    // It is already June 11 in Lusaka, so only this household can use its own June 11 rate.
    await db.insert(householdFxRateOverrides).values({
      ...pair, householdId: fixture.homeHouseholdId, actorUserId: fixture.home.id,
      effectiveDate: NEXT_DAY, validThrough: NEXT_DAY, rate: "7.5000",
    });
    await expectTotals("home", "75.00", "300.00");
    await expectTotals("other", "25.00", "100.00");
  } finally {
    clock.mockRestore();
    try {
      if (insertedRateIds.length) await db.delete(fxRates).where(inArray(fxRates.id, insertedRateIds));
    } finally {
      await cleanPriceFixture(fixture);
    }
  }
}, 30_000);
