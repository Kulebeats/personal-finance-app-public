/**
 * Missing and withheld amounts leave progress unavailable while any visible
 * target remains readable.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GoalDetailsSection } from "../components/GoalDetailsSection";
import type { Goal } from "../types";

vi.mock("@/hooks/useGoals", () => ({
  useArchiveGoal: () => ({ mutate: vi.fn(), isPending: false }),
  useCompleteGoal: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/components/session/ProtectedImage", () => ({
  ProtectedImage: () => null,
}));

vi.mock("../components/GoalProgressBar", () => ({
  GoalProgressBar: () => <div data-testid="progress-bar" />,
}));

const baseGoal: Goal = {
  id: "goal-1",
  householdId: "h1",
  name: "Family holiday",
  targetAmount: "50000.00",
  currentAmount: "0",
  currency: "ZMW",
  startDate: "2026-10-01",
  type: "save_up",
  status: "on_track",
  isCompleted: false,
  isArchived: false,
  createdAt: "2026-10-01",
  updatedAt: "2026-10-01",
};

function renderSection(goal: Goal) {
  return render(
    <GoalDetailsSection
      goal={goal}
      formatCurrency={(amount, currency) => `${currency === "USD" ? "$" : "K"}${amount.toFixed(2)}`}
      onEdit={vi.fn()}
      onClose={vi.fn()}
      percentComplete={0}
      progressAmount={0}
      targetAmount={50000}
      remainingAmount={50000}
      usesHoldings={false}
    />,
  );
}

describe("GoalDetailsSection with withheld progress", () => {
  it("shows the visible target when the goal's progress is unavailable", () => {
    renderSection({ ...baseGoal, progressAvailability: "unavailable" });

    expect(screen.getByText("Progress unavailable")).toBeInTheDocument();
    expect(screen.getByText("Target: K50000.00")).toBeInTheDocument();
    expect(screen.queryByTestId("progress-bar")).not.toBeInTheDocument();
    expect(screen.queryByText("On track")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit goal" })).toBeEnabled();
    expect(screen.queryByText("0%")).not.toBeInTheDocument();
    expect(screen.queryByText("K0.00")).not.toBeInTheDocument();
    expect(screen.queryByText(/Remaining/)).not.toBeInTheDocument();
  });

  it("still shows the progress bar and amounts when progress is available", () => {
    renderSection({ ...baseGoal, progressAvailability: "available" });

    expect(screen.queryByText("Progress unavailable")).not.toBeInTheDocument();
    expect(screen.getByTestId("progress-bar")).toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getByText("On track")).toBeVisible();
    expect(screen.getByText("Remaining: K50000.00")).toBeInTheDocument();
  });

  it("formats a visible target in the goal currency", () => {
    renderSection({ ...baseGoal, currency: "USD", progressAvailability: "unavailable" });
    expect(screen.getByText("Target: $50000.00")).toBeInTheDocument();
  });

  it("does not display the target or progress of a redacted debt goal", () => {
    renderSection({ ...baseGoal, type: "pay_down", progressAvailability: "unavailable",
      targetAmount: null, currentAmount: null, debtAccountId: null, status: null, isCompleted: null });
    expect(screen.getByText("Progress unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/Target:/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("progress-bar")).not.toBeInTheDocument();
  });

  it.each(["currentAmount", "targetAmount"] as const)("treats a null %s as unavailable even with an available flag", field => {
    renderSection({ ...baseGoal, currency: "USD", progressAvailability: "available", [field]: null, monthlyProjection: "99.00" });

    expect(screen.getByText("Progress unavailable")).toBeInTheDocument();
    if (field === "currentAmount") {
      expect(screen.getByText("Target: $50000.00")).toBeVisible();
    } else {
      expect(screen.queryByText(/Target:/)).not.toBeInTheDocument();
    }
    expect(screen.queryByTestId("progress-bar")).not.toBeInTheDocument();
    expect(screen.queryByText("0%")).not.toBeInTheDocument();
    expect(screen.queryByText("On track")).not.toBeInTheDocument();
    expect(screen.queryByText(/Remaining|Monthly projection/)).not.toBeInTheDocument();
  });
});
