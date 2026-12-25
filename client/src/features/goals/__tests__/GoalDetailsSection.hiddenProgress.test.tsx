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

vi.mock("../hooks/useGoalCorrections", () => ({
  useReopenGoal: () => ({ mutate: vi.fn(), isPending: false }),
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

function renderSection(goal: Goal, remainingAmount = 50000) {
  return render(
    <GoalDetailsSection
      goal={goal}
      formatCurrency={(amount, currency) => `${currency === "USD" ? "$" : "K"}${amount.toFixed(2)}`}
      onEdit={vi.fn()}
      onClose={vi.fn()}
      percentComplete={0}
      progressAmount={0}
      targetAmount={50000}
      remainingAmount={remainingAmount}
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

describe("GoalDetailsSection for a completed goal", () => {
  const completed: Goal = { ...baseGoal, status: "completed", isCompleted: true };

  it("offers Reopen, not an edit the server refuses", () => {
    renderSection(completed);
    expect(screen.queryByRole("button", { name: "Edit goal" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen goal" })).toBeEnabled();
    expect(screen.getByText("Reopen this goal to change its details.")).toBeVisible();
  });

  it("says a goal at its target can't be changed", () => {
    renderSection(completed, 0);
    expect(screen.queryByRole("button", { name: /^(Edit|Reopen) goal$/ })).not.toBeInTheDocument();
    expect(screen.getByText("A completed goal's details can't be changed.")).toBeVisible();
  });
});

describe("GoalDetailsSection target date labels", () => {
  it("shows the entered April 1 DATE even when progress is unavailable", () => {
    renderSection({ ...baseGoal, targetDate: "2026-04-01", currentAmount: null, progressAvailability: "unavailable" });

    expect(screen.getByText("Progress unavailable")).toBeVisible();
    expect(screen.getByText("Target: K50000.00")).toBeVisible();
    expect(screen.getByText("Target: " + new Date(2026, 3, 1, 12).toLocaleDateString())).toBeVisible();
  });

  it.each([
    { kind: "null", overrides: { targetDate: null } },
    { kind: "absent", overrides: {} },
  ] satisfies Array<{ kind: string; overrides: Partial<Goal> }>)(
    "omits the date label while the visible target amount remains for a $kind target date",
    ({ overrides }) => {
      renderSection({ ...baseGoal, ...overrides, currentAmount: null, progressAvailability: "unavailable" });

      expect(screen.getByText("Progress unavailable")).toBeVisible();
      expect(screen.getByText("Target: K50000.00")).toBeVisible();
      expect(screen.getAllByText(/^Target:/)).toHaveLength(1);
    },
  );

  it("preserves viewer-local day formatting for a target timestamp", () => {
    renderSection({ ...baseGoal, targetDate: "2026-04-01T00:30:00.000Z" });

    const instant = new Date(Date.UTC(2026, 3, 1, 0, 30));
    expect(screen.getByText("Target: " + instant.toLocaleDateString())).toBeVisible();
  });
});
