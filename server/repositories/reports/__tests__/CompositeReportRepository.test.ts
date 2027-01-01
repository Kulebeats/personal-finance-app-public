import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

// Mock db before imports
vi.mock("../../../db", () => {
  // The annual report's own transaction reads the household's zone; its sub-reports are mocked.
  const tx = { select: () => ({ from: () => ({ where: async () => [{ timeZone: null }] }) }) };
  const mockDb = {
    select: vi.fn(),
    execute: vi.fn(),
    transaction: async (read: (reader: typeof tx) => Promise<unknown>) => read(tx),
  };
  return { db: mockDb };
});

import { CompositeReportRepository } from "../CompositeReportRepository";
import { SpendingReportRepository } from "../SpendingReportRepository";
import { CashflowReportRepository } from "../CashflowReportRepository";
import { NetWorthReportRepository } from "../NetWorthReportRepository";
import type { ReportsNetWorthResponse } from "@shared/reports";

const money = (value: number, currency: string = "USD") => ({
  amount: value.toFixed(2),
  currency,
});

describe("CompositeReportRepository", () => {
  let repository: CompositeReportRepository;
  let mockSpending: SpendingReportRepository;
  let mockCashflow: CashflowReportRepository;
  let mockNetWorth: NetWorthReportRepository;

  beforeEach(() => {
    vi.clearAllMocks();

    mockSpending = new SpendingReportRepository();
    mockCashflow = new CashflowReportRepository();
    mockNetWorth = new NetWorthReportRepository();

    repository = new CompositeReportRepository(
      mockSpending,
      mockCashflow,
      mockNetWorth
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("getAnnualReport", () => {
    it("aggregates cashflow, net worth, and breakdowns", async () => {
      // Mock getHouseholdCurrency
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );

      // Mock cashflow
      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        range: {
          from: "2024-01-01",
          to: "2024-12-31",
          interval: "month",
          baseCurrency: "USD",
        },
        series: [
          {
            label: "Jan",
            income: money(5000),
            expenses: money(3000),
            debt: money(500),
            savings: money(1500),
            savingsRate: 30,
          },
          {
            label: "Feb",
            income: money(5500),
            expenses: money(3200),
            debt: money(400),
            savings: money(1900),
            savingsRate: 35,
          },
        ],
        totals: {
          income: money(10500),
          expenses: money(6200),
          debt: money(900),
          savings: money(3400),
          savingsRate: 32,
        },
      } as any);

      // Mock net worth
      const readPair = vi.spyOn(mockNetWorth, "getNetWorthComparison");
      vi.spyOn(mockNetWorth, "getNetWorth").mockResolvedValue({
        range: { baseCurrency: "USD" },
        series: [
          {
            id: "Net Worth",
            data: [
              { x: "Jan", y: money(50000) },
              { x: "Feb", y: money(53000) },
            ],
          },
        ],
        latest: {
          assets: money(80000),
          liabilities: money(27000),
          netWorth: money(53000),
        },
      } as any);

      // Mock spending breakdowns
      vi.spyOn(mockSpending, "getSpendingBreakdown").mockResolvedValue({
        range: { from: "2024-01-01", to: "2024-12-31", baseCurrency: "USD" },
        groupBy: "categoryGroup",
        total: money(3000),
        items: [
          {
            id: "g1",
            entityId: "g1",
            label: "Housing",
            value: money(2000),
            percent: 67,
            color: "#fff",
          },
        ],
      } as any);

      const result = await repository.getAnnualReport("household-1", {
        year: 2024,
      });

      expect(result.year).toBe(2024);
      expect(result.totals.income).toEqual(money(10500));
      expect(result.totals.expenses).toEqual(money(6200));
      expect(result.monthly).toHaveLength(2);
      expect(result).not.toHaveProperty("elapsedMonths");
      expect(mockCashflow.getCashflow).toHaveBeenCalled();
      expect(mockNetWorth.getNetWorth).toHaveBeenCalled();
      expect(readPair).not.toHaveBeenCalled();
    });

    it.each(["UTC", "America/Los_Angeles"])("uses 12 months for a completed year on a %s host", async (hostZone) => {
      const range = { from: "2025-01-01", to: "2025-12-31", interval: "month" as const, baseCurrency: "ZMW" };
      const zero = money(0, "ZMW");
      const change = money(1200, "ZMW");
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue("ZMW");
      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        range: { ...range, elapsedPeriods: 12 },
        series: [],
        totals: { income: zero, expenses: zero, debt: zero, savings: zero, savingsRate: 0 },
      });
      vi.spyOn(mockNetWorth, "getNetWorth").mockResolvedValue({
        range,
        series: [{ id: "Net Worth", data: [{ x: range.from, y: zero }, { x: range.to, y: change }] }],
        latest: { date: range.to, assets: change, liabilities: zero, netWorth: change },
      });
      vi.spyOn(mockSpending, "getSpendingBreakdown").mockResolvedValue({
        range, groupBy: "category", total: zero, items: [],
      });

      vi.stubEnv("TZ", hostZone);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
        expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(hostZone);
        const result = await repository.getAnnualReport("household-1", { year: 2025 });
        expect(result.monthsInRange).toBe(12);
        expect(result.elapsedMonths).toBe(12);
        expect(result.totals.totalNetWorthChange).toEqual(change);
        expect(result.totals.avgMonthlyNetWorthChange).toEqual(money(100, "ZMW"));
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it.each([
      "undated", "zero current", "zero prior", "missing prior", "live prior", "live current", "current currency", "prior currency",
    ] as const)("compares annual figures with %s net worth evidence", async scenario => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );

      vi.spyOn(mockCashflow, "getCashflow")
        .mockResolvedValueOnce({
          range: {
            from: "2024-01-01",
            to: "2024-12-31",
            interval: "month",
            baseCurrency: "USD",
          },
          series: [
            {
              periodStart: "2024-01-01",
              periodEnd: "2024-01-01",
              label: "Jan",
              income: money(6000),
              expenses: money(3500),
              debt: money(0),
              savings: money(2500),
              savingsRate: 42,
            },
          ],
          totals: {
            income: money(6000),
            expenses: money(3500),
            debt: money(0),
            savings: money(2500),
            savingsRate: 42,
          },
        })
        .mockResolvedValueOnce({
          range: {
            from: "2022-01-01",
            to: "2022-12-31",
            interval: "month",
            baseCurrency: "USD",
          },
          series: [
            {
              periodStart: "2022-01-01",
              periodEnd: "2022-01-01",
              label: "Jan",
              income: money(5000),
              expenses: money(3000),
              debt: money(0),
              savings: money(2000),
              savingsRate: 40,
            },
          ],
          totals: {
            income: money(5000),
            expenses: money(3000),
            debt: money(0),
            savings: money(2000),
            savingsRate: 40,
          },
        });

      const worth = (year: number, value: number, coverage: ReportsNetWorthResponse["historyCoverage"],
        baseCurrency: string): ReportsNetWorthResponse => {
        const date = scenario === "undated" ? "Jan" : `${year}-12-31`;
        return {
          range: { from: `${year}-01-01`, to: `${year}-12-31`, interval: "month", baseCurrency },
          historyCoverage: coverage,
          series: [{ id: "Net Worth", data: [{ x: date, y: money(value, baseCurrency) }] }],
          latest: { date, assets: money(value, baseCurrency), liabilities: money(0, baseCurrency), netWorth: money(value, baseCurrency) },
        };
      };
      const single = vi.spyOn(mockNetWorth, "getNetWorth");
      const pair = vi.spyOn(mockNetWorth, "getNetWorthComparison").mockResolvedValue({
        current: worth(2024, scenario === "zero current" ? 0 : 50000,
          scenario === "live current" ? "current_only" : "snapshots", scenario === "current currency" ? "EUR" : "USD"),
        previous: scenario === "missing prior" ? null : worth(2022, scenario === "zero prior" ? 0 : 50000,
          scenario === "live prior" ? "current_only" : "snapshots", scenario === "prior currency" ? "EUR" : "USD"),
      });

      vi.spyOn(mockSpending, "getSpendingBreakdown").mockResolvedValue({
        range: { from: "2024-01-01", to: "2024-12-31", baseCurrency: "USD" },
        groupBy: "categoryGroup",
        total: money(0),
        items: [],
      } as any);

      const report = repository.getAnnualReport("household-1", {
        year: 2024,
        compareYear: 2022,
        userId: "reader",
      });

      if (scenario === "current currency" || scenario === "prior currency") {
        await expect(report).rejects.toMatchObject({ code: "CONFLICT" });
        return;
      }
      const result = await report;
      expect(single).not.toHaveBeenCalled();
      expect(pair).toHaveBeenCalledExactlyOnceWith("household-1",
        { from: "2024-01-01", to: "2024-12-31", interval: "month", scope: "household", userId: "reader" },
        { from: "2022-01-01", to: "2022-12-31" });
      expect(result.comparison).toBeDefined();
      expect(result.comparison?.incomeChangePct).toBe(20); // (6000-5000)/5000 = 20%
      expect(result.comparison?.netWorthChangePct).toBe(scenario === "zero current" ? -100 : 0);
      expect(result.comparison?.noBasis).toEqual(scenario === "zero current" ? ["debtPaid"] : ["debtPaid", "netWorth"]);
    });
  });

  describe("getSankey", () => {
    it("returns sankey diagram data", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );

      // Mock the sankey helper result
      vi.spyOn(repository, "getSankey").mockResolvedValue({
        range: { from: "2024-01-01", to: "2024-01-31", baseCurrency: "USD" },
        mode: "income_to_expense_groups",
        totals: {
          income: money(10000),
          expenses: money(6000),
          savings: money(4000),
        },
        sankey: {
          nodes: [
            {
              id: "income",
              nodeColor: "#000",
              entityType: "synthetic",
              entityId: "income",
            },
            {
              id: "expenses",
              nodeColor: "#111",
              entityType: "categoryGroup",
              entityId: "expenses",
            },
          ],
          links: [
            { source: "income", target: "expenses", value: money(3000) },
          ],
        },
      } as any);

      const result = await repository.getSankey("household-1", {
        from: "2024-01-01",
        to: "2024-01-31",
        mode: "income_to_expense_groups",
      });

      expect(result.sankey.nodes).toBeDefined();
      expect(result.sankey.links).toBeDefined();
      expect(result.totals).toBeDefined();
    });
  });
});
