/** @vitest-environment jsdom */
// OPS-006: a week with nothing to compare against (changePercent null) shows no
// trend arrow and no "0.0% vs last week"; a real change still shows its percent.
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ changePercent: null as number | null }));
vi.mock("../WeeklyRecapContext", () => ({ useWeeklyRecap: () => ({
  data: { spending: { total: 15.5, hasData: true, changePercent: state.changePercent, trend: [], topCategories: [] } },
  isChecking: false, nextStep: vi.fn(), prevStep: vi.fn(), submitStepFeedback: vi.fn(),
}) }));
vi.mock("@/contexts/SettingsContext", () => ({ useFormatters: () => ({ formatCurrency: (value: number) => `ZMW ${value}` }) }));
vi.mock("../components/WeeklyChart", () => ({ default: () => null }));
import SpendingStep from "../steps/SpendingStep";

describe("recap spending comparison", () => {
  it("shows no percent when last week had no spending", () => {
    state.changePercent = null;
    render(<SpendingStep />);
    expect(screen.getByText("No spending last week to compare with")).toBeInTheDocument();
    expect(screen.queryByText(/vs last week/)).not.toBeInTheDocument();
  });

  it("shows the change when there is one", () => {
    state.changePercent = 1.01;
    render(<SpendingStep />);
    expect(screen.getByText("1.0% vs last week")).toBeInTheDocument();
  });
});
