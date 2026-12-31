import { expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
import { getMockAnnualData } from "../mockReportsData";

const money = (amount: string) => ({ amount, currency: "ZMW" });

function annualWithShortfalls(shortfallMonths: number): ReportsAnnualResponse {
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  for (let month = 0; month < shortfallMonths; month++) {
    // Income at the low end, expenses at the high end, and ordinary debt and net worth.
    random.mockReturnValueOnce(0).mockReturnValueOnce(0.99)
      .mockReturnValueOnce(0.5).mockReturnValueOnce(0.5);
  }
  try {
    return getMockAnnualData(2026);
  } finally {
    random.mockRestore();
  }
}

it("publishes monthly and annual savings as income minus expenses before debt repayments", () => {
  const annual = annualWithShortfalls(1);
  expect(annual.monthly).toHaveLength(12);
  expect(annual.monthly[0]).toMatchObject({
    periodStart: "2026-01-01",
    income: money("29750.00"),
    expenses: money("30624.00"),
    debtPaid: money("3000.00"),
    savingsContributions: money("-874.00"),
    netSavings: money("-874.00"),
    savingsRate: -2.94,
    netSavingsRate: -2.94,
  });
  expect(annual.monthly[1]).toMatchObject({
    income: money("35000.00"),
    expenses: money("22000.00"),
    savingsContributions: money("13000.00"),
    netSavings: money("13000.00"),
    savingsRate: 37.14,
    netSavingsRate: 37.14,
  });
  expect(annual.totals).toMatchObject({
    income: money("414750.00"),
    expenses: money("272624.00"),
    debtPaid: money("36000.00"),
    savingsContributions: money("142126.00"),
    netSavings: money("142126.00"),
    savingsRate: 34.27,
    netSavingsRate: 34.27,
  });
  const cumulative = annual.cumulativeSeries.find((series) => series.id === "SavingsContributions");
  expect(cumulative?.data[0]?.y).toEqual(money("-874.00"));
  expect(cumulative?.data[1]?.y).toEqual(money("12126.00"));
  expect(cumulative?.data.at(-1)?.y).toEqual(money("142126.00"));
});

it("keeps a full-year demo shortfall signed in the totals and cumulative series", () => {
  const annual = annualWithShortfalls(12);
  expect(annual.totals).toMatchObject({
    income: money("357000.00"),
    expenses: money("367488.00"),
    savingsContributions: money("-10488.00"),
    netSavings: money("-10488.00"),
    savingsRate: -2.94,
    netSavingsRate: -2.94,
  });
  const cumulative = annual.cumulativeSeries.find((series) => series.id === "SavingsContributions");
  expect(cumulative?.data.at(-1)?.y).toEqual(money("-10488.00"));
});
