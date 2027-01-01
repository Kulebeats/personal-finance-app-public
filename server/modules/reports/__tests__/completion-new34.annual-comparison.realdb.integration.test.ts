import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse, ReportsCustomResponse } from "@shared/reports";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  categories, categoryGroups, households, investmentTransactions, netWorthSnapshots, transactions,
} from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { NetWorthReportRepository } from "../../../repositories/reports/NetWorthReportRepository";
import { SpendingReportRepository } from "../../../repositories/reports/SpendingReportRepository";
import { calendarClock } from "../../../services/householdCalendarToday";

async function annual(actor: SignedHousehold,
  { year = 2026, includePending = false, includeTransfers = false } = {}): Promise<ReportsAnnualResponse> {
  const response = await request(actor.app).get("/api/reports/annual").set(actor.headers)
    .query({ year, compareYear: year - 1, scope: "household", includePending, includeTransfers }).expect(200);
  return response.body.data;
}

async function customChart(actor: SignedHousehold, method: "GET" | "POST",
  { year, primaryMetric, groupBy, showComparison = true }: {
    year: number; primaryMetric: string; groupBy?: string; showComparison?: boolean;
  }): Promise<ReportsCustomResponse> {
  const params = { from: `${year}-01-01`, to: `${year}-12-31`, chartType: "line", primaryMetric, groupBy, showComparison };
  const req = method === "GET"
    ? request(actor.app).get("/api/reports/custom").query(params)
    : request(actor.app).post("/api/reports/custom").send(params);
  const response = await req.set(actor.headers).expect(200);
  expect(response.body.success).toBe(true);
  return response.body.data;
}

const ownKwacha = (amount: string) => ({ amount, currency: "ZMW" });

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
      const first = await annual(actor);
      expect(first.comparison).toMatchObject({ incomeChangePct: 0, netWorthChangePct: 0 });
      expect(first.comparison?.noBasis).toEqual(
        ["income", "expenses", "savingsContributions", "netSavings", "debtPaid", "netWorth"]);

      await db.insert(transactions).values([income("2025-03-10", "100.00"), income("2025-03-11", "100.00", true)]);
      const capture = (date: string, netWorth: string, totalAssets: string, totalLiabilities: string) => ({
        date, netWorth, totalAssets, totalLiabilities, householdId: actor.householdId, currency: "ZMW",
      });
      await db.insert(netWorthSnapshots).values([
        capture("2025-08-31", "-100.00", "0.00", "100.00"), capture("2026-08-31", "-50.00", "0.00", "50.00"),
      ]);

      const booked = await annual(actor);
      expect(booked.comparison).toMatchObject({ incomeChangePct: 50, netWorthChangePct: 50 }); // owing less is a rise
      expect(booked.comparison?.noBasis).toEqual(["expenses", "debtPaid"]); // savings are income less expenses

      const withPending = await annual(actor, { includePending: true });
      expect(withPending.totals.income.amount).toBe("200.00");
      expect(withPending.comparison?.incomeChangePct).toBe(0);
      expect(withPending.breakdown.income.map(({ value }) => value.amount)).toEqual(["200.00"]);

      const grouped = await customChart(actor, "GET", { year: 2026, primaryMetric: "income", groupBy: "merchant" });
      expect(grouped.data).toEqual([{ label: "No merchant", primary: 150, groupKey: "no-merchant" }]);
      expect(grouped.money).toEqual({
        points: [{ label: "No merchant", primary: ownKwacha("150.00"), groupKey: "no-merchant" }],
        totals: { primary: ownKwacha("150.00"), average: ownKwacha("150.00") },
      });
      expect(grouped.comparison).toEqual({ metric: "income", currency: "ZMW",
        current: { from: "2026-01-01", to: "2026-09-29", value: ownKwacha("150.00") },
        previous: { from: "2025-01-01", to: "2025-09-29", value: ownKwacha("100.00") },
      });
    } finally {
      clock.mockRestore();
      await actor.cleanup();
    }
  }, 30_000);

  it("compares an unfinished year with the same days of last year, and a finished year with all of it", async () => {
    const actor = await createSignedHousehold("new34-annual-same-days", "ZMW");
    const clock = vi.spyOn(calendarClock, "now");
    try {
      await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
      const accountId = await insertAccount(actor);
      await db.insert(transactions).values([
        ["2026-01-01", "10.00"], ["2026-09-29", "90.00"], ["2026-09-30", "400.00"], // the last is after the cutoff
        ["2027-01-01", "20.00"], ["2027-09-29", "130.00"], ["2028-01-05", "75.00"], ["2028-02-29", "75.00"],
      ].map(([date, amount]) => ({
        date, amount, householdId: actor.householdId, ownerUserId: actor.userId, accountId,
        name: "Synthetic same-day income", type: "income" as const, currency: "ZMW",
      })));
      const capture = (date: string, netWorth: string) => ({
        date, netWorth, totalAssets: netWorth, totalLiabilities: "0.00", householdId: actor.householdId, currency: "ZMW",
      });
      await db.insert(netWorthSnapshots).values([
        capture("2026-09-29", "200.00"), capture("2026-12-31", "800.00"), capture("2027-09-28", "300.00"),
      ]);
      const at = async (instant: string, year: number) => {
        clock.mockReturnValue(new Date(instant));
        return (await annual(actor, { year })).comparison;
      };

      expect(await at("2027-09-29T12:00:00Z", 2027)).toMatchObject({
        previousRange: { from: "2026-01-01", to: "2026-09-29" }, incomeChangePct: 50, netWorthChangePct: 50,
      });
      // 31 December 23:00 UTC is already 1 January in Lusaka: one day is compared with one day.
      const newYear = await at("2026-12-31T23:00:00Z", 2027);
      expect(newYear).toMatchObject({ previousRange: { from: "2026-01-01", to: "2026-01-01" }, incomeChangePct: 100 });
      expect(newYear?.noBasis).toContain("netWorth"); // every 2026 capture is later in the year
      // 2027 has no 29 February: 150.00 against the 20.00 of 1 January to 28 February.
      expect(await at("2028-02-29T12:00:00Z", 2028)).toMatchObject({
        previousRange: { from: "2027-01-01", to: "2027-02-28" }, incomeChangePct: 650,
      });
      // Finished: 150.00 against all 500.00, and the last captures of both years.
      expect(await at("2028-02-29T12:00:00Z", 2027)).toMatchObject({
        previousRange: { from: "2026-01-01", to: "2026-12-31" }, incomeChangePct: -70, netWorthChangePct: -62.5,
      });
      // 2025 has no capture: today's 300.00 is not its net worth, on either side of the comparison.
      expect((await at("2027-09-29T12:00:00Z", 2025))?.noBasis).toContain("netWorth");
      expect((await at("2027-09-29T12:00:00Z", 2026))?.noBasis).toContain("netWorth");
      // A year that has not begun has nothing to compare.
      expect(await at("2026-09-29T12:00:00Z", 2027)).toBeUndefined();

      clock.mockReturnValue(new Date("2028-02-29T12:00:00Z"));
      const elapsed = await customChart(actor, "POST", { year: 2028, primaryMetric: "income" });
      expect(elapsed.comparison).toEqual({ metric: "income", currency: "ZMW",
        current: { from: "2028-01-01", to: "2028-02-29", value: ownKwacha("150.00") },
        previous: { from: "2027-01-01", to: "2027-02-28", value: ownKwacha("20.00") },
      });
    } finally {
      clock.mockRestore();
      await actor.cleanup();
    }
  }, 30_000);

  it("leaves out a capture dated tomorrow for the household, in the totals, the chart and the comparison", async () => {
    const actor = await createSignedHousehold("new34-annual-west", "ZMW");
    // 03:00 UTC on 30 September is still 29 September in Los Angeles.
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-30T03:00:00Z"));
    try {
      await db.update(households).set({ timeZone: "America/Los_Angeles" }).where(eq(households.id, actor.householdId));
      const capture = (date: string, netWorth: string) => ({
        date, netWorth, totalAssets: netWorth, totalLiabilities: "0.00", householdId: actor.householdId, currency: "ZMW",
      });
      await db.insert(netWorthSnapshots).values([
        capture("2025-09-29", "100.00"), capture("2025-09-30", "900.00"),
        capture("2026-09-29", "150.00"), capture("2026-09-30", "200.00"),
      ]);

      const { comparison, totals, cumulativeSeries } = await annual(actor);
      expect(comparison).toMatchObject({ previousRange: { from: "2025-01-01", to: "2025-09-29" }, netWorthChangePct: 50 });
      expect(comparison?.noBasis).not.toContain("netWorth");
      expect(totals.netWorth.amount).toBe("150.00");
      expect(cumulativeSeries.find(({ id }) => id === "NetWorth")?.data.map(({ y }) => y.amount)).toEqual(["150.00"]);

      const chart = await customChart(actor, "GET", { year: 2026, primaryMetric: "netWorth" });
      expect(chart.comparison).toEqual({ metric: "netWorth", currency: "ZMW",
        current: { from: "2026-01-01", to: "2026-09-29", asOf: "2026-09-29", value: ownKwacha("150.00") },
        previous: { from: "2025-01-01", to: "2025-09-29", asOf: "2025-09-29", value: ownKwacha("100.00") },
      });
      expect(chart.data).toEqual([{ label: "2026-09-29", primary: 150 }]);
      expect(chart.money).toEqual({
        points: [{ label: "2026-09-29", primary: ownKwacha("150.00") }],
        totals: { primary: ownKwacha("150.00"), average: ownKwacha("150.00") },
      });
      const plainChart = await customChart(actor, "POST", { year: 2026, primaryMetric: "netWorth", showComparison: false });
      expect(plainChart.data).toEqual(chart.data);
      expect(plainChart.money).toEqual(chart.money);
      expect(plainChart.netWorth).toMatchObject({ status: "recorded", asOf: "2026-09-29", value: ownKwacha("150.00") });
      expect(plainChart).not.toHaveProperty("comparison");
    } finally {
      clock.mockRestore();
      await actor.cleanup();
    }
  }, 30_000);

  it("never shows today's net worth as another year's, and says when it is today's", async () => {
    const actor = await createSignedHousehold("new34-annual-net-worth", "ZMW");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-29T23:59:59Z"));
    const readNetWorth = NetWorthReportRepository.prototype.getNetWorthComparison;
    const netWorth = vi.spyOn(NetWorthReportRepository.prototype, "getNetWorthComparison");
    const none = { status: "not_recorded", asOf: null, value: null, change: null };
    const kwacha = (amount: string) => expect.objectContaining({ amount, currency: "ZMW" });
    try {
      await insertAccount(actor);
      expect((await annual(actor)).netWorthInYear)
        .toMatchObject({ status: "live", asOf: "2026-09-29", value: { currency: "ZMW" }, change: null });
      expect((await annual(actor, { year: 2025 })).netWorthInYear).toEqual(none);
      expect((await annual(actor, { year: 2027 })).netWorthInYear).toEqual(none);

      // Midnight before the live value is read: it belongs to the day after this report's.
      netWorth.mockImplementationOnce(async function (this: NetWorthReportRepository, ...args) {
        clock.mockReturnValue(new Date("2026-09-30T00:00:01Z"));
        return readNetWorth.apply(this, args);
      });
      expect((await annual(actor)).netWorthInYear).toEqual(none);
      expect(netWorth).toHaveBeenLastCalledWith(actor.householdId,
        { from: "2026-01-01", to: "2026-09-29", interval: "month", scope: "household", userId: actor.userId },
        { from: "2025-01-01", to: "2025-09-29" });

      const capture = (date: string, amount: string) => ({
        date, netWorth: amount, totalAssets: amount, totalLiabilities: "0.00", householdId: actor.householdId, currency: "ZMW",
      });
      await db.insert(netWorthSnapshots).values(capture("2026-08-31", "200.00"));
      expect((await annual(actor)).netWorthInYear)
        .toEqual({ status: "recorded", asOf: "2026-08-31", value: kwacha("200.00"), change: null });
      await db.insert(netWorthSnapshots).values(capture("2026-09-28", "180.00"));
      expect((await annual(actor)).netWorthInYear)
        .toEqual({ status: "recorded", asOf: "2026-09-28", value: kwacha("180.00"), change: { from: "2026-08-31", amount: kwacha("-20.00") } });
    } finally {
      netWorth.mockRestore();
      clock.mockRestore();
      await actor.cleanup();
    }
  }, 30_000);

  it("keeps one date and one set of rows when midnight and a write fall between its reads", async () => {
    const actor = await createSignedHousehold("new34-annual-one-snapshot", "ZMW");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-29T23:59:59Z"));
    const readBreakdown = SpendingReportRepository.prototype.getSpendingBreakdown;
    const breakdown = vi.spyOn(SpendingReportRepository.prototype, "getSpendingBreakdown");
    try {
      const accountId = await insertAccount(actor);
      const income = (date: string, amount: string) => ({
        date, amount, householdId: actor.householdId, ownerUserId: actor.userId, accountId,
        name: "Synthetic snapshot income", type: "income" as const, currency: "ZMW",
      });
      await db.insert(transactions).values([
        income("2025-09-29", "50.00"), income("2025-09-30", "400.00"), income("2026-09-29", "100.00"), income("2026-09-30", "30.00"),
      ]);
      breakdown.mockImplementationOnce(async function (this: SpendingReportRepository, ...args) {
        clock.mockReturnValue(new Date("2026-09-30T00:00:01Z"));
        await db.insert(transactions).values(income("2026-09-28", "900.00"));
        return readBreakdown.apply(this, args);
      });

      const report = await annual(actor);
      expect(breakdown).toHaveBeenCalledTimes(2);
      expect(report.totals.income.amount).toBe("100.00");
      expect(report.breakdown.income.map(({ value }) => value.amount)).toEqual(["100.00"]);
      expect(report.comparison).toMatchObject({ previousRange: { to: "2025-09-29" }, incomeChangePct: 100 });
    } finally {
      breakdown.mockRestore();
      clock.mockRestore();
      await actor.cleanup();
    }
  }, 30_000);

  it("breaks income and expenses down into rows that add up to the totals, with and without transfers", async () => {
    const actor = await createSignedHousehold("new34-annual-footing", "ZMW");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-29T12:00:00Z"));
    try {
      const wallet = await insertAccount(actor);
      const savings = await insertAccount(actor);
      const card = await insertAccount(actor, { type: "credit", isAsset: false });
      const groups = Array.from({ length: 11 }, (_, index) => ({
        id: randomUUID(), householdId: actor.householdId, name: `Synthetic group ${index}`, type: "expenses" as const,
        budgetMode: "by_category" as const, displayOrder: index,
      }));
      await db.insert(categoryGroups).values(groups);
      const groupCategories = groups.map(({ id, name }, index) => ({
        id: randomUUID(), householdId: actor.householdId, groupId: id, name, includeInBudget: true, displayOrder: index,
      }));
      await db.insert(categories).values(groupCategories);
      const posting = { date: "2026-02-10", householdId: actor.householdId, ownerUserId: actor.userId, currency: "ZMW" };
      const transfer = (from: string, to: string, amount: string) => [
        { ...posting, name: "Synthetic transfer out", type: "transfer" as const, amount, accountId: from, transferAccountId: to, isTransferIn: false },
        { ...posting, name: "Synthetic transfer in", type: "transfer" as const, amount, accountId: to, transferAccountId: from, isTransferIn: true },
      ];
      // 1.00 to 11.00 in eleven groups, a move between own accounts, and a card repayment.
      await db.insert(transactions).values(groupCategories.map(({ id }, index) => ({
        ...posting, name: "Synthetic expense", type: "expense" as const, amount: `${index + 1}.00`, accountId: wallet, categoryId: id,
      })));
      await db.insert(transactions).values([...transfer(wallet, savings, "40.00"), ...transfer(wallet, card, "25.00")]);
      await db.insert(investmentTransactions).values({
        householdId: actor.householdId, accountId: savings, transactionDate: posting.date, type: "dividend", currency: "ZMW", amount: "7.50",
      });

      const cents = (amount: string) => BigInt(amount.replace(".", ""));
      const sum = (rows: { value: { amount: string } }[]) => rows.reduce((total, { value }) => total + cents(value.amount), 0n);
      for (const [includeTransfers, income, expenses] of [[false, "7.50", "66.00"], [true, "47.50", "106.00"]] as const) {
        const { totals, breakdown } = await annual(actor, { includeTransfers });
        expect(totals).toMatchObject({ income: { amount: income }, expenses: { amount: expenses }, debtPaid: { amount: "25.00" } });
        expect(sum(breakdown.income)).toBe(cents(income));
        expect(sum(breakdown.expenses)).toBe(cents(expenses));
        // The Cash Flow screen's own breakdown follows the same switch.
        const spending = await request(actor.app).get("/api/reports/spending/breakdown").set(actor.headers).query({
          from: "2026-01-01", to: "2026-12-31", groupBy: "categoryGroup", type: "expense", scope: "household", includeTransfers,
        }).expect(200);
        expect(spending.body.data.total.amount).toBe(expenses);
      }
    } finally {
      clock.mockRestore();
      await actor.cleanup(async () => {
        await db.delete(investmentTransactions).where(eq(investmentTransactions.householdId, actor.householdId));
        await db.delete(transactions).where(eq(transactions.householdId, actor.householdId));
        await db.delete(categories).where(eq(categories.householdId, actor.householdId));
        await db.delete(categoryGroups).where(eq(categoryGroups.householdId, actor.householdId));
      });
    }
  }, 30_000);
});
