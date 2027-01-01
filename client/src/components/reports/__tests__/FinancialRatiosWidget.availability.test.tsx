/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportsFinancialRatiosResponse } from "@shared/reports";
import { FinancialRatiosWidget } from "../FinancialRatiosWidget";

const query = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@/hooks/use-reports", () => ({
  useCurrentYearRange: () => ({ year: 2026, from: "2026-01-01", to: "2026-12-31" }),
  useReportsFinancialRatios: () => ({ data: query.data, isLoading: false, error: null }),
}));

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const metrics = {
  dti: { title: "Debt-to-Income", value: "10.0%", grade: "Good" },
  emergencyFund: { title: "Emergency Fund", value: "8.0 mo", grade: "Good" },
  liquidityRatio: { title: "Liquidity Ratio", value: "2.0x", grade: "Warning" },
  burnRate: { title: "Burn Rate", value: "8.0 mo", grade: "Warning" },
} as const;
type Metric = keyof typeof metrics;
type Grade = "Good" | "Warning" | "Bad";
const metricKeys: Metric[] = ["dti", "emergencyFund", "liquidityRatio", "burnRate"];

function annualReport(): ReportsFinancialRatiosResponse {
  const monthlyIncome = zmw("1000.00");
  const monthlyExpenses = zmw("300.00");
  const liquidAssets = zmw("2400.00");
  return {
    range: { from: "2026-01-01", to: "2026-12-31", baseCurrency: "ZMW" },
    ratios: {
      dti: { value: 10, monthlyDebt: zmw("100.00"), monthlyIncome, status: "good" },
      emergencyFund: { value: 8, months: 8, monthlyExpenses, liquidAssets, status: "good" },
      liquidityRatio: { value: 2, liquidAssets, currentLiabilities: zmw("1200.00"), status: "warning" },
      burnRate: { value: 8, months: 8, liquidAssets, monthlyExpenses, status: "warning" },
      savingsRate: { value: 70, savings: zmw("8400.00"), income: zmw("12000.00") },
      netSavingsRate: { value: 70, netSavings: zmw("8400.00"), income: zmw("12000.00") },
    },
  };
}

function mount(data: unknown) {
  query.data = data;
  render(<FinancialRatiosWidget />);
}

function card(metric: Metric) {
  return within(screen.getByRole("group", { name: metrics[metric].title }));
}

function expectUnavailable(metric: Metric) {
  const target = card(metric);
  expect(target.getByText("Unavailable")).toBeVisible();
  expect(target.queryByText(/^(?:-?\d+(?:\.\d+)?|NaN|-?Infinity)\s*(?:%|x|mo)$/i)).not.toBeInTheDocument();
  expect(target.queryByRole("img", { name: /^(Good|Warning|Bad)$/i })).not.toBeInTheDocument();
}

function expectMeasured(metric: Metric, value: string = metrics[metric].value, grade: Grade = metrics[metric].grade) {
  const target = card(metric);
  expect(target.getByText(value)).toBeVisible();
  expect(target.getByRole("img", { name: grade })).toBeVisible();
  expect(target.queryByText("Unavailable")).not.toBeInTheDocument();
}

function expectMeasuredSiblings(unavailable: Metric) {
  for (const metric of metricKeys) {
    if (metric !== unavailable) expectMeasured(metric);
  }
}

afterEach(cleanup);

describe("Financial Health ratio availability", () => {
  it.each([
    { monthlyIncome: "0.00", legacyValue: 0 },
    { monthlyIncome: "-1000.00", legacyValue: -10 },
  ])("withholds DTI and its grade for $monthlyIncome monthly income", ({ monthlyIncome, legacyValue }) => {
    const data = annualReport();
    data.ratios.dti = { ...data.ratios.dti, monthlyIncome: zmw(monthlyIncome), value: legacyValue };
    mount(data);

    expectUnavailable("dti");
    expectMeasuredSiblings("dti");
  });

  it("rounds a DTI tie to one decimal and retains the Warning grade", () => {
    const data = annualReport();
    data.ratios.dti = {
      value: 25.45, monthlyDebt: zmw("254.50"), monthlyIncome: zmw("1000.00"), status: "warning",
    };
    data.ratios.liquidityRatio = {
      ...data.ratios.liquidityRatio, currentLiabilities: zmw("3054.00"), value: 0.79, status: "bad",
    };
    mount(data);

    expectMeasured("dti", "25.5%", "Warning");
    expect(card("dti").queryByText("25.4%")).not.toBeInTheDocument();
  });

  it("withholds the zero and 999 sentinels when expenses and liabilities are absent", () => {
    const data = annualReport();
    const zero = zmw("0.00");
    data.ratios.dti = { ...data.ratios.dti, monthlyDebt: zero, value: 0 };
    data.ratios.emergencyFund = { ...data.ratios.emergencyFund, monthlyExpenses: zero, value: 0, months: 0, status: "bad" };
    data.ratios.burnRate = { ...data.ratios.burnRate, monthlyExpenses: zero, value: 0, months: 0, status: "bad" };
    data.ratios.liquidityRatio = { ...data.ratios.liquidityRatio, currentLiabilities: zero, value: 999, status: "good" };
    mount(data);

    expectMeasured("dti", "0.0%", "Good");
    expectUnavailable("emergencyFund");
    expectUnavailable("liquidityRatio");
    expectUnavailable("burnRate");
  });

  it("keeps measured zeros with positive expenses and liabilities and explains the DTI estimate", () => {
    const data = annualReport();
    const liquidAssets = zmw("0.00");
    data.ratios.emergencyFund = { ...data.ratios.emergencyFund, liquidAssets, value: 0, months: 0, status: "bad" };
    data.ratios.burnRate = { ...data.ratios.burnRate, liquidAssets, value: 0, months: 0, status: "bad" };
    data.ratios.liquidityRatio = { ...data.ratios.liquidityRatio, liquidAssets, value: 0, status: "bad" };
    mount(data);

    expectMeasured("dti");
    expect(card("dti").getByText("Estimated using current liabilities divided by 12")).toBeVisible();
    expectMeasured("emergencyFund", "0.0 mo", "Bad");
    expectMeasured("burnRate", "0.0 mo", "Bad");
    expectMeasured("liquidityRatio", "0.0x", "Bad");
  });

  it("keeps genuine 999 ratios with positive denominators", () => {
    const data = annualReport();
    const denominator = zmw("12.00");
    const liquidAssets = zmw("11988.00");
    data.ratios.dti = { ...data.ratios.dti, monthlyDebt: zmw("1.00"), value: 0.1 };
    data.ratios.emergencyFund = { value: 999, months: 999, monthlyExpenses: denominator, liquidAssets, status: "good" };
    data.ratios.burnRate = { value: 999, months: 999, monthlyExpenses: denominator, liquidAssets, status: "good" };
    data.ratios.liquidityRatio = { value: 999, currentLiabilities: denominator, liquidAssets, status: "good" };
    mount(data);

    expectMeasured("dti", "0.1%", "Good");
    expectMeasured("emergencyFund", "999.0 mo", "Good");
    expectMeasured("burnRate", "999.0 mo", "Good");
    expectMeasured("liquidityRatio", "999.0x", "Good");
  });

  const badMetricCases: { name: string; metric: Metric; fields: Record<string, unknown> }[] = [
    { name: "malformed monthly debt", metric: "dti", fields: { monthlyDebt: zmw("not-money") } },
    { name: "missing monthly expenses", metric: "emergencyFund", fields: { monthlyExpenses: undefined } },
    { name: "different operand currencies", metric: "burnRate", fields: { monthlyExpenses: { amount: "300.00", currency: "EUR" } } },
    {
      name: "operands in a different currency from the report",
      metric: "liquidityRatio",
      fields: { liquidAssets: { amount: "2400.00", currency: "EUR" }, currentLiabilities: { amount: "1200.00", currency: "EUR" } },
    },
    { name: "nonfinite DTI", metric: "dti", fields: { value: Infinity } },
    { name: "nonfinite emergency months", metric: "emergencyFund", fields: { months: NaN } },
    { name: "nonfinite emergency grade basis", metric: "emergencyFund", fields: { value: Infinity } },
    { name: "nonfinite liquidity", metric: "liquidityRatio", fields: { value: NaN } },
    { name: "nonfinite burn months", metric: "burnRate", fields: { months: -Infinity } },
    { name: "nonfinite burn grade basis", metric: "burnRate", fields: { value: Infinity } },
    { name: "null ratio on the wire", metric: "liquidityRatio", fields: { value: null } },
  ];

  it.each(badMetricCases)("withholds only the affected metric for $name", ({ metric, fields }) => {
    const report = annualReport();
    mount({ ...report, ratios: { ...report.ratios, [metric]: { ...report.ratios[metric], ...fields } } });

    expectUnavailable(metric);
    expectMeasuredSiblings(metric);
  });
});
