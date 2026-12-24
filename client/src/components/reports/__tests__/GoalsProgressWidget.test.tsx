/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsGoalsProgressResponse } from "@shared/reports";
import { GoalsProgressWidget } from "../GoalsProgressWidget";

const eur = (amount: string) => ({ amount, currency: "EUR" });
const gbp = (amount: string) => ({ amount, currency: "GBP" });
const usd = (amount: string) => ({ amount, currency: "USD" });
const activeDebt = { type: "pay_down" as const, targetAmount: eur("0.00"),
  progressAvailability: "available" as const, onTrack: true };
const data: ReportsGoalsProgressResponse = {
  goals: [
    { ...activeDebt, id: "half", name: "Half repaid debt", currentAmount: eur("500.25"), progress: 50 },
    { ...activeDebt, id: "paid", name: "Fully repaid debt", currentAmount: eur("0.00"), progress: 100 },
    { id: "private", name: "Private debt", type: "pay_down", currentAmount: null, targetAmount: null,
      progress: null, progressAvailability: "unavailable", onTrack: null },
    { id: "savings", name: "Rainy day savings", type: "save_up", currentAmount: gbp("200.00"), targetAmount: gbp("1000.00"),
      progress: 20, progressAvailability: "available", onTrack: true },
  ],
  summary: { totalGoals: 4, onTrackCount: 3, behindCount: 0, completedCount: 1 },
};

let report = data;

vi.mock("@/hooks/use-reports", () => ({
  useReportsGoalsProgress: () => ({ data: report, isLoading: false, error: null }),
}));
vi.mock("@/contexts/SettingsContext", () => ({ useFormatters: () => ({ currency: "GBP" }) }));

beforeEach(() => { report = data; });
afterEach(cleanup);

it("shows debt remaining in its native currency and keeps the savings and unavailable rows", () => {
  render(<GoalsProgressWidget />);

  expect(screen.getByText("50%")).toBeDefined();
  expect(screen.getByText("100%")).toBeDefined();
  expect(screen.getByText("€500.25 remaining")).toBeDefined();
  expect(screen.getByText("€0.00 remaining")).toBeDefined();
  expect(screen.getByText("Private debt")).toBeDefined();
  expect(screen.getByText("Progress unavailable")).toBeVisible();
  expect(screen.getAllByText(/ saved$/).map(label => label.textContent)).toEqual(["£200 saved"]);
  expect(screen.getAllByText(/^of /).map(label => label.textContent)).toEqual(["of £1,000"]);
});

it("keeps exact savings and monthly amounts in their native units under GBP display settings", () => {
  report = {
    goals: [{
      id: "native",
      name: "USD travel",
      type: "save_up",
      targetAmount: usd("1000.75"),
      currentAmount: usd("200.25"),
      progress: 20,
      monthlyRequired: usd("20.50"),
      progressAvailability: "available",
      onTrack: true,
    }],
    summary: { totalGoals: 1, onTrackCount: 1, behindCount: 0, completedCount: 0 },
  };

  render(<GoalsProgressWidget />);

  expect(screen.getByText("$200.25 saved")).toBeVisible();
  expect(screen.getByText("of $1,000.75")).toBeVisible();
  expect(screen.getByText("$20.50/mo needed")).toBeVisible();
  expect(screen.getByText("1 on track")).toBeVisible();
});

it("uses a neutral message for an investment with an unpriced visible holding", () => {
  report = {
    goals: [{
      id: "unpriced",
      name: "Retirement investment",
      type: "investment",
      targetAmount: usd("2000.00"),
      currentAmount: null,
      progress: null,
      monthlyRequired: null,
      progressAvailability: "unavailable",
      onTrack: null,
    }],
    summary: { totalGoals: 1, onTrackCount: 0, behindCount: 0, completedCount: 0 },
  };

  render(<GoalsProgressWidget />);

  expect(screen.getByText("Retirement investment")).toBeVisible();
  expect(screen.getByText("Progress unavailable")).toBeVisible();
  expect(screen.getByText("Target: $2,000.00")).toBeVisible();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("shows only the explicitly available shared target when progress is unavailable", () => {
  report = {
    goals: [
      { id: "shared", name: "Shared savings", type: "save_up", targetAmount: usd("864.50"),
        currentAmount: usd("321.45"), progress: 37, monthlyRequired: usd("45.67"),
        progressAvailability: "unavailable", onTrack: true },
      { id: "withheld", name: "Shared investment", type: "investment", targetAmount: null,
        currentAmount: null, progress: null, monthlyRequired: null,
        progressAvailability: "unavailable", onTrack: null },
      { id: "private", name: "Private debt", type: "pay_down", targetAmount: eur("938.71"),
        currentAmount: eur("482.36"), progress: 48, monthlyRequired: null,
        progressAvailability: "unavailable", onTrack: null },
      { id: "unknown-unit", name: "Savings with unknown unit", type: "save_up",
        targetAmount: { amount: "197.26", currency: "12!" }, currentAmount: null,
        progress: null, monthlyRequired: null, progressAvailability: "unavailable", onTrack: null },
    ],
    summary: { totalGoals: 4, onTrackCount: 0, behindCount: 0, completedCount: 0 },
  };

  render(<GoalsProgressWidget />);

  expect(screen.getByText("Shared savings")).toBeVisible();
  expect(screen.getByText("Shared investment")).toBeVisible();
  expect(screen.getByText("Private debt")).toBeVisible();
  expect(screen.getByText("Savings with unknown unit")).toBeVisible();
  expect(screen.getByText("0 on track")).toBeVisible();
  expect(screen.getAllByText(/^Target:/).map(label => label.textContent)).toEqual(["Target: $864.50"]);
  expect(screen.getAllByText("Progress unavailable")).toHaveLength(4);
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(screen.queryByText(/321\.45|45\.67|938\.71|482\.36|37%|48%/)).not.toBeInTheDocument();
});
