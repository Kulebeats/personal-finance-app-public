import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { Goal } from "@/hooks/useGoals";
import { ContributionsSection } from "../components/ContributionsSection";

vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "USD", theme: "light", numberFormat: "US" } }),
}));

const goal: Goal = {
  id: "available", householdId: "household", name: "Savings", type: "save_up", status: "on_track",
  progressAvailability: "available", currency: "ZMW", targetAmount: "125.50", currentAmount: "25.50",
  startDate: "2026-11-01", targetDate: "2026-12-15", isCompleted: false, isArchived: false,
  createdAt: "2026-11-01", updatedAt: "2026-11-01",
};

it("shows available amounts in their goal currency and keeps visible targets when progress is unavailable", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 10, 15, 12));
    render(<SettingsProvider>
      <ContributionsSection goals={[
        goal,
        { ...goal, id: "zero", name: "Dollar savings", currency: "USD", currentAmount: "0.00", targetAmount: "300.00" },
        { ...goal, id: "withheld", name: "Hidden source", progressAvailability: "unavailable", currentAmount: "678.00",
          targetAmount: "700.75" },
        { ...goal, id: "unpriced", name: "Unpriced source", currentAmount: null, targetAmount: "810.25" },
        { ...goal, id: "hidden-target", name: "Hidden target", currentAmount: null, targetAmount: null },
      ]} />
    </SettingsProvider>);

    expect(screen.getByText("K25.50 of K125.50")).toBeVisible();
    expect(screen.getByText("K50.00")).toBeVisible();
    expect(screen.getByText("K100.00")).toBeVisible();
    expect(screen.getByText("$0.00 of $300.00")).toBeVisible();
    expect(screen.getByText("$150.00")).toBeVisible();
    expect(screen.getByText("Progress unavailable · Target: K700.75")).toBeVisible();
    expect(screen.getByText("Progress unavailable · Target: K810.25")).toBeVisible();
    expect(screen.getByText("Progress unavailable", { exact: true })).toBeVisible();
    expect(screen.getAllByText("—", { exact: true })).toHaveLength(6);
    expect(screen.queryByText(/K678\.00|K0\.00 of/)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});
