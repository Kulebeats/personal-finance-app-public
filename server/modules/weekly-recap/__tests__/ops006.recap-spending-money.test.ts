/**
 * OPS-006 (Rule 1): the in-app recap's spending figures are computed on Money,
 * never on floats. A week of K202.01 after K200.00 is a change of exactly
 * 1.005 %, which rounds half-up to 1.01 %; float arithmetic gives
 * 1.0049999999999955 and rounds it to 1.00 %. An amount the reports layer
 * returns that is not a decimal is an error, never a silent zero.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MoneyDto } from "@shared/money";

const state = vi.hoisted(() => ({ weeks: new Map<string, { total: MoneyDto; items: { value: MoneyDto }[] }>() }));
vi.mock("../../../db", () => ({ db: {}, pool: {} }));
vi.mock("../../../utils/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../repositories/HouseholdRepository", () => ({
  householdRepository: { findMember: async () => ({ role: "owner" }) },
}));
vi.mock("../../../repositories/UserDisplayPreferences", () => ({
  getWeeklyRecapSettings: async () => ({ enabled: true, emailEnabled: false, dayOfWeek: 1, includeGoals: true, includeRecurring: false }),
}));
vi.mock("../recap-worth.reader", () => ({ readRecipientWorth: async () => null }));
vi.mock("../../../services/RecurringService", () => ({ recurringService: { getUpcomingBills: async () => [] } }));
vi.mock("../../../services/AnalyticsService", () => ({
  analyticsService: {
    getSpendingBreakdown: async (_household: string, _user: string, range: { from: string }) => {
      const week = state.weeks.get(range.from);
      if (!week) throw new Error(`no synthetic week ${range.from}`);
      return {
        total: week.total,
        items: week.items.map((item, index) => ({
          id: `cat-${index}`, entityId: `cat-${index}`, entityType: "category", label: `Synthetic ${index}`,
          value: item.value, percent: 100,
        })),
      };
    },
  },
}));

import { weeklyRecapService } from "../weekly-recap.service";

const zmw = (amount: string): MoneyDto => ({ amount, currency: "ZMW" });
const week = (amount: string) => ({ total: zmw(amount), items: [{ value: zmw(amount) }] });
const recap = () => weeklyRecapService.getRecap("synthetic-household", "synthetic-user", "2026-11-16", "2026-11-22");

beforeEach(() => { state.weeks.clear(); });

describe("recap spending on Money (OPS-006)", () => {
  it("computes the week-on-week change exactly, rounding the half cent up", async () => {
    state.weeks.set("2026-11-16", week("202.01"));
    state.weeks.set("2026-11-09", week("200.00"));

    const { spending } = await recap();

    expect(spending).toMatchObject({ total: 202.01, hasData: true, changePercent: 1.01 });
    expect(spending.topCategories).toEqual([expect.objectContaining({ amount: 202.01 })]);
  });

  it("reports no comparison (null, not 0 %) against a week with no spending", async () => {
    state.weeks.set("2026-11-16", week("15.50"));
    state.weeks.set("2026-11-09", { total: zmw("0.00"), items: [] });

    expect((await recap()).spending).toMatchObject({ total: 15.5, changePercent: null });
  });

  it("refuses an amount that is not a decimal instead of counting it as zero", async () => {
    state.weeks.set("2026-11-16", { total: zmw("not-a-number"), items: [] });
    state.weeks.set("2026-11-09", week("200.00"));

    await expect(recap()).rejects.toThrow();
  });

  it.each(["NaN", "Infinity"])("refuses a %s amount, which Decimal would otherwise accept", async (amount) => {
    state.weeks.set("2026-11-16", { total: zmw(amount), items: [] });
    state.weeks.set("2026-11-09", week("200.00"));

    await expect(recap()).rejects.toThrow("INVALID_MONEY");
  });

  // A10: `amount || "0"` once read an empty amount as zero, so K200 last week became a 100 % decrease.
  it("refuses an empty amount instead of counting it as zero", async () => {
    state.weeks.set("2026-11-16", { total: zmw(""), items: [] });
    state.weeks.set("2026-11-09", week("200.00"));

    await expect(recap()).rejects.toThrow("INVALID_MONEY");
  });
});
