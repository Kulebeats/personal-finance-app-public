import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import type { Goal } from "@shared/schema";

// Mock db before imports
vi.mock("../../../db", () => {
  const mockDb = {
    select: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  };
  mockDb.transaction.mockImplementation((read) => read(mockDb));
  return { db: mockDb };
});

// Mock forecasting utility
vi.mock("../../../utils/forecasting", () => ({
  generateForecast: vi.fn().mockReturnValue({
    baseline: { months: 12, average: 52000, trend: 1000 },
    projection: [
      {
        month: "2024-06",
        predicted: 55000,
        lowerBound: 52000,
        upperBound: 58000,
      },
      {
        month: "2024-07",
        predicted: 56000,
        lowerBound: 52500,
        upperBound: 59500,
      },
    ],
  }),
}));

import { db } from "../../../db";
import { AnalyticsReportRepository } from "../AnalyticsReportRepository";
import { SpendingReportRepository } from "../SpendingReportRepository";
import { CashflowReportRepository } from "../CashflowReportRepository";
import { NetWorthReportRepository } from "../NetWorthReportRepository";
import { CalculationError } from "../../../core/calculations/errors";
import { calendarClock } from "../../../services/householdCalendarToday";

const money = (value: number, currency: string = "USD") => ({
  amount: value.toFixed(2),
  currency,
});

function createSelectResult<T>(result: T[]) {
  const chain: any = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    then: (resolve: (value: T[]) => void) =>
      Promise.resolve(result).then(resolve),
  };
  return chain;
}

describe("AnalyticsReportRepository", () => {
  let repository: AnalyticsReportRepository;
  let mockSpending: SpendingReportRepository;
  let mockCashflow: CashflowReportRepository;
  let mockNetWorth: NetWorthReportRepository;

  beforeEach(() => {
    vi.clearAllMocks();

    mockSpending = new SpendingReportRepository();
    mockCashflow = new CashflowReportRepository();
    mockNetWorth = new NetWorthReportRepository();

    repository = new AnalyticsReportRepository(
      mockSpending,
      mockCashflow,
      mockNetWorth
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("getFinancialRatios", () => {
    it("calculates DTI, emergency fund, and liquidity ratios", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );

      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        range: { from: "2024-01-01", to: "2024-01-31", interval: "month", baseCurrency: "USD", elapsedPeriods: 1 },
        totals: {
          income: money(10000),
          expenses: money(6000),
          debt: money(1000),
          savings: money(3000),
        },
        series: [
          {
            label: "Jan",
            income: money(10000),
            expenses: money(6000),
            debt: money(1000),
            savings: money(3000),
            savingsRate: 30,
          },
        ],
      } as any);

      // Liquid, then liability accounts, each already converted to base (NEW-02)
      const row = (id: string, type: string, baseBalance: string) =>
        ({ id, name: id, type, currency: "USD", baseBalance });
      vi.mocked(db.select)
        .mockReturnValueOnce(createSelectResult([{ timeZone: "UTC" }]))
        .mockReturnValueOnce(createSelectResult([row("acc-cash", "checking", "20000")]))
        .mockReturnValueOnce(createSelectResult([row("acc-card", "credit", "5000")]));

      const result = await repository.getFinancialRatios("household-1", {
        from: "2024-01-01",
        to: "2024-01-31",
      });

      expect(result.ratios.savingsRate).toBeDefined();
      expect(result.ratios.dti).toBeDefined();
      expect(result.ratios.emergencyFund).toBeDefined();
      expect(result.ratios.liquidityRatio).toBeDefined();
    });
  });

  describe("getDebtAnalysis", () => {
    it("returns debt breakdown by type", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );

      vi.mocked(db.select)
        .mockReturnValueOnce(createSelectResult([{ timeZone: "UTC" }]))
        .mockReturnValueOnce(createSelectResult([
          { id: "acc-1", name: "Credit Card", type: "credit", currency: "USD", baseBalance: "2000" },
          { id: "acc-2", name: "Car Loan", type: "loan", currency: "USD", baseBalance: "15000" },
        ]));

      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        series: [
          {
            label: "Jan",
            income: money(5000),
            expenses: money(3000),
            debt: money(500),
            savings: money(1500),
            savingsRate: 30,
          },
        ],
      } as any);

      const result = await repository.getDebtAnalysis("household-1", {
        from: "2024-01-01",
        to: "2024-01-31",
      });

      expect(result.totalDebt).toEqual(money(17000));
      expect(result.debtByType).toHaveLength(2);
      expect(result.topDebtAccounts.map((a) => a.name)).toEqual(["Car Loan", "Credit Card"]);
      expect(result.paymentTrend).toHaveLength(1);
      expect(result).not.toHaveProperty("elapsedMonths");
      expect(result.paymentTrend[0]).toEqual({ period: "Jan", amount: money(500) });
      expect(result.paymentTrend[0]).not.toHaveProperty("periodStart");
    });
  });

  describe("getGoalsProgress", () => {
    const goalRow = (
      goal: Pick<Goal, "id" | "name" | "targetAmount" | "currentAmount" | "status" | "targetDate">,
      progressVisible: boolean,
    ) => ({
      goal: { type: "save_up", currency: "USD", progressSource: "contributions", originalBalance: null, ...goal },
      progressVisible, linkedAccountVisible: progressVisible, debtAccountVisible: progressVisible,
    });

    it("returns goals with progress calculations", async () => {
      vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-01-01T01:00:00.000Z"));
      vi.mocked(db.select)
        .mockReturnValueOnce(createSelectResult([{ role: "admin" }]))
        .mockReturnValueOnce(createSelectResult([
          goalRow({
            id: "goal-1",
            name: "Emergency Fund",
            targetAmount: "10000",
            currentAmount: "5000",
            targetDate: "2026-02-01",
            status: "on_track",
          }, true),
          goalRow({
            id: "goal-2",
            name: "Vacation",
            targetAmount: "3000",
            currentAmount: "3000",
            targetDate: "2024-06-01",
            status: "completed",
          }, true),
        ]))
        .mockReturnValueOnce(createSelectResult([{ timeZone: "America/Los_Angeles" }]));

      const result = await repository.getGoalsProgress("household-1", { scope: "household", userId: "user-1" });

      expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
      expect(result.goals).toHaveLength(2);
      expect(result.goals[0].progress).toBe(50);
      expect(result.goals[0].monthlyRequired).toEqual(money(2500));
      expect(result.goals[1].progress).toBe(100);
      expect(result.summary.completedCount).toBe(1);
      expect(result.summary.onTrackCount).toBe(2); // Both on_track and completed
    });

    it("allows a current member to read progress in mine scope", async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(createSelectResult([{ role: "member" }]))
        .mockReturnValueOnce(createSelectResult([goalRow({
          id: "goal-1", name: "Emergency Fund", targetAmount: "10000", currentAmount: "5000", targetDate: null, status: "on_track",
        }, true)]));

      const result = await repository.getGoalsProgress("household-1", { scope: "mine", userId: "user-1" });

      expect(result.goals).toMatchObject([{ id: "goal-1", progress: 50, progressAvailability: "available" }]);
    });

    it.each([
      { label: "a current member requesting household scope", scope: "household", membership: [{ role: "member" }],
        message: "Household scope requires admin or owner role" },
      { label: "a viewer without a current membership", scope: "mine", membership: [],
        message: "Access denied. You are not a member of this household." },
      { label: "a viewer with an unsupported current role", scope: "mine", membership: [{ role: "unknown" }],
        message: "Access denied. You are not a member of this household." },
    ])("refuses $label before reading goals", async ({ scope, membership, message }) => {
      vi.mocked(db.select).mockReturnValueOnce(createSelectResult(membership));

      await expect(repository.getGoalsProgress("household-1", { scope, userId: "user-1" }))
        .rejects.toMatchObject({ name: "ForbiddenError", statusCode: 403, code: "FORBIDDEN", message });
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it("lists goals with withheld progress when no viewer is supplied", async () => {
      vi.mocked(db.select).mockReturnValueOnce(createSelectResult([goalRow({
        id: "goal-1", name: "Emergency Fund", targetAmount: "10000", currentAmount: "5000", targetDate: null, status: "on_track",
      }, false)]));

      const result = await repository.getGoalsProgress("household-1", {});

      expect(result.goals).toMatchObject([{
        id: "goal-1", targetAmount: money(10000), currentAmount: null, progress: null, onTrack: null, progressAvailability: "unavailable",
      }]);
      expect(result.summary).toEqual({ totalGoals: 1, onTrackCount: 0, behindCount: 0, completedCount: 0 });
    });
  });

  describe("getForecast", () => {
    it.each(["UTC", "Invalid/Zone"])("generates a stored-history net worth forecast with saved zone %s", async (timeZone) => {
      vi.mocked(db.select).mockReturnValueOnce(createSelectResult([{ timeZone }]));
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );
      vi.spyOn(mockNetWorth, "getNetWorth").mockResolvedValue({
        range: { baseCurrency: "USD" },
        series: [
          {
            id: "Net Worth",
            data: [
              { x: "2026-01-31", y: money(50000) },
              { x: "2026-02-28", y: money(52000) },
              { x: "2026-03-31", y: money(54000) },
            ],
          },
        ],
        latest: { assets: money(54000), liabilities: money(0), netWorth: money(54000) },
      } as any);

      const result = await repository.getForecast("household-1", {
        metric: "net-worth",
        projectionMonths: 6,
      });

      expect(result.metric).toBe("net-worth");
      expect(result.projection).toBeDefined();
      expect(result.projection.length).toBeGreaterThan(0);
    });

    it("generates forecast based on expenses history", async () => {
      vi.mocked(db.select).mockReturnValueOnce(createSelectResult([{ timeZone: "UTC" }]));
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );
      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        series: [
          {
            label: "Jan",
            income: money(5000),
            expenses: money(3000),
            debt: money(0),
            savings: money(2000),
            savingsRate: 40,
          },
          {
            label: "Feb",
            income: money(5000),
            expenses: money(3200),
            debt: money(0),
            savings: money(1800),
            savingsRate: 36,
          },
        ],
      } as any);

      const result = await repository.getForecast("household-1", {
        metric: "expenses",
        projectionMonths: 3,
      });

      expect(result.metric).toBe("expenses");
      expect(result.projection).toBeDefined();
    });
  });

  describe("executeCustomChart", () => {
    it("executes custom chart with time series data", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );
      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        series: [
          {
            label: "Jan",
            income: money(5000),
            expenses: money(3000),
            debt: money(0),
            savings: money(2000),
            savingsRate: 40,
          },
          {
            label: "Feb",
            income: money(5500),
            expenses: money(3200),
            debt: money(0),
            savings: money(2300),
            savingsRate: 42,
          },
        ],
      } as any);

      const result = await repository.executeCustomChart("household-1", {
        config: {
          name: "Monthly Income",
          chartType: "line",
          primaryMetric: "income",
        },
        from: "2024-01-01",
        to: "2024-02-28",
      });

      expect(result.data).toHaveLength(2);
      expect(result.data[0].primary).toBe(5000);
      expect(result.totals.primary).toBe(10500);
    });

    it("executes custom chart with grouped data", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );
      vi.spyOn(mockSpending, "getSpendingBreakdown").mockResolvedValue({
        range: { from: "2024-01-01", to: "2024-01-31", baseCurrency: "USD" },
        groupBy: "category",
        total: money(3000),
        items: [
          {
            id: "cat-1",
            entityId: "cat-1",
            label: "Food",
            value: money(1500),
            percent: 50,
            color: "#fff",
          },
          {
            id: "cat-2",
            entityId: "cat-2",
            label: "Transport",
            value: money(1000),
            percent: 33,
            color: "#fff",
          },
          {
            id: "cat-3",
            entityId: "cat-3",
            label: "Entertainment",
            value: money(500),
            percent: 17,
            color: "#fff",
          },
        ],
      } as any);

      const result = await repository.executeCustomChart("household-1", {
        config: {
          name: "Expense Breakdown",
          chartType: "pie",
          primaryMetric: "expenses",
          groupBy: "category",
        },
        from: "2024-01-01",
        to: "2024-01-31",
      });

      expect(result.data).toHaveLength(3);
      expect(result.totals.primary).toBe(3000);
    });

    it("averages a grouped total in Money, not as a float", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue("USD");
      const item = (id: string, value: number) => ({ id, entityId: id, label: id, value: money(value), percent: 33, color: "#fff" });
      vi.spyOn(mockSpending, "getSpendingBreakdown").mockResolvedValue({
        range: { from: "2024-01-01", to: "2024-01-31", baseCurrency: "USD" },
        groupBy: "category",
        total: money(3.45),
        items: [item("a", 1.15), item("b", 1.15), item("c", 1.15)],
      } as any);

      const result = await repository.executeCustomChart("household-1", {
        config: { name: "Split", chartType: "pie", primaryMetric: "expenses", groupBy: "category" },
        from: "2024-01-01", to: "2024-01-31",
      });

      // 3.45 / 3 as numbers is 1.1500000000000001.
      expect(result.totals.primary).toBe(3.45);
      expect(result.totals.average).toBe(1.15);
    });

    it("refuses an amount in another currency as a missing rate, never adding it at 1", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue("ZMW");
      vi.spyOn(mockCashflow, "getCashflow").mockResolvedValue({
        series: [
          { label: "Jan", income: money(100, "ZMW"), expenses: money(40, "ZMW"), debt: money(0, "ZMW"), savings: money(60, "ZMW"), savingsRate: 60 },
          { label: "Feb", income: money(100, "ZMW"), expenses: money(3, "SZL"), debt: money(0, "ZMW"), savings: money(97, "ZMW"), savingsRate: 97 },
        ],
      } as any);

      const run = repository.executeCustomChart("household-1", {
        config: { name: "Spend", chartType: "bar", primaryMetric: "expenses" },
        from: "2024-01-01", to: "2024-02-29",
      });

      await expect(run).rejects.toBeInstanceOf(CalculationError);
      await expect(run).rejects.toMatchObject({ code: "MISSING_FX_RATE", context: { from: "SZL", to: "ZMW" } });
    });

    it("enforces 36-month time window limit", async () => {
      vi.spyOn(repository, "getHouseholdCurrency" as any).mockResolvedValue(
        "USD"
      );
      await expect(
        repository.executeCustomChart("household-1", {
          config: {
            name: "Long Range Chart",
            chartType: "line",
            primaryMetric: "income",
          },
          from: "2020-01-01",
          to: "2024-01-31", // More than 36 months
        })
      ).rejects.toThrow("Custom chart time window cannot exceed 36 months");
    });
  });
});
