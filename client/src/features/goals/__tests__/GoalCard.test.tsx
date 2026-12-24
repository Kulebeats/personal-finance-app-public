import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { GoalCard } from "../components/GoalCard";
import { GoalListItem } from "../components/GoalListItem";
import type { Goal } from "../types";

// Mock useFormatters
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    formatCurrency: (val: number | string) => `$${val}`,
  }),
}));

// Mock GoalStatusBadge (optional, but good for isolation if complex)
vi.mock("../components/GoalStatusBadge", () => ({
  GoalStatusBadge: ({ status }: { status: string }) => (
    <div data-testid="status-badge">{status}</div>
  ),
}));

// Mock GoalProgressBar
vi.mock("../components/GoalProgressBar", () => ({
  GoalProgressBar: ({
    current,
    target,
  }: {
    current: number;
    target: number;
  }) => (
    <div
      data-testid="progress-bar"
      data-current={current}
      data-target={target}
    />
  ),
}));

const mockSaveUpGoal: Goal = {
  id: "1",
  householdId: "h1",
  name: "Vacation",
  targetAmount: "1000",
  currentAmount: "250",
  currency: "USD",
  startDate: "2023-01-01",
  type: "save_up",
  status: "on_track",
  isCompleted: false,
  isArchived: false,
  createdAt: "2023-01-01",
  updatedAt: "2023-01-01",
  goalType: "vacation",
};

const mockPayDownGoal: Goal = {
  id: "2",
  householdId: "h1",
  name: "Credit Card",
  targetAmount: "5000",
  currentAmount: "4000",
  currency: "USD",
  startDate: "2023-01-01",
  type: "pay_down",
  status: "behind",
  isCompleted: false,
  isArchived: false,
  createdAt: "2023-01-01",
  updatedAt: "2023-01-01",
  goalType: "credit_card",
};

describe("GoalCard", () => {
  it("renders safe_up goal details accurately", () => {
    render(<GoalCard goal={mockSaveUpGoal} />);
    expect(screen.getByText("Vacation")).toBeInTheDocument();
    expect(screen.getByText("Save Up")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    // 250 / 1000 = 25%
    expect(screen.getByText("25%")).toBeInTheDocument();
    expect(screen.getByTestId("status-badge")).toHaveTextContent("on_track");
    expect(screen.getByText("$250")).toBeInTheDocument(); // Saved amount
    expect(screen.getByText("$1000")).toBeInTheDocument(); // Target amount
  });

  it("renders pay_down goal details accurately", () => {
    render(<GoalCard goal={mockPayDownGoal} />);
    expect(screen.getByText("Credit Card")).toBeInTheDocument();
    expect(screen.getByText("Pay Down")).toBeInTheDocument();
    expect(screen.getByText("Remaining")).toBeInTheDocument(); // Different label
    // Pay down is calculated differently?
    // In GoalCard logic: isPayDown ? (originalBalance ? ... : 0) : (current/target)
    // Wait, the logic for PayDown progress in GoalCard.tsx:
    // const progress = isPayDown ? goal.originalBalance ? ... : 0 : (current/target)
    // If originalBalance is missing, progress is 0.
    // Let's add originalBalance to mockPayDownGoal if we want to test progress logic or assert 0%.

    // In this case render, it should show 0% if originalBalance is missing.
    // Or simpler, check that "Pay Down" text exists.
    expect(screen.getByText("Pay Down")).toBeInTheDocument();
    expect(screen.getByText("$4000")).toBeInTheDocument(); // Current amount is debt remaining
  });

  it.each([false, true])("retains the visible target when current progress is missing (compact: %s)", compact => {
    const { rerender } = render(<GoalCard goal={{ ...mockSaveUpGoal, currentAmount: null, progressAvailability: "available" }} compact={compact} />);
    expect(screen.getByText("Progress unavailable")).toBeVisible();
    expect(screen.getByText(compact ? "Target: $1000" : "$1000")).toBeVisible();
    expect(screen.queryByText("$0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("progress-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("status-badge")).not.toBeInTheDocument();

    rerender(<GoalCard goal={{ ...mockSaveUpGoal, currentAmount: "0.00", progressAvailability: "available" }} compact={compact} />);
    expect(screen.queryByText("Progress unavailable")).not.toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getByTestId("status-badge")).toHaveTextContent("on_track");
  });

  it("calls onClick handler when clicked", () => {
    const handleClick = vi.fn();
    const { container } = render(
      <GoalCard goal={mockSaveUpGoal} onClick={handleClick} />
    );
    // The Card component spreads props to the div.
    // We can assume the first child of container is the Card div.
    if (container.firstChild) {
      fireEvent.click(container.firstChild as Element);
      expect(handleClick).toHaveBeenCalledTimes(1);
    } else {
      throw new Error("Card container not found");
    }
  });
});

describe("GoalListItem", () => {
  it("shows 0% for a pay-down goal whose card owed nothing when it was created", () => {
    render(<GoalListItem goal={{ ...mockPayDownGoal, targetAmount: "0.00", originalBalance: "0.00", currentAmount: "0.00" }} />);
    expect(screen.getByText("0%")).toBeInTheDocument();
  });

  it("keeps the target and only shows status when zero progress is available", () => {
    const goal = { ...mockSaveUpGoal, currentAmount: "0.00", progressAvailability: "available" as const };
    const { rerender } = render(<GoalListItem goal={goal} />);
    expect(screen.getByText("$0")).toBeInTheDocument();
    expect(screen.getByTestId("status-badge")).toHaveTextContent("on_track");

    rerender(<GoalListItem goal={{ ...goal, currentAmount: null }} />);
    expect(screen.getByText("Progress unavailable")).toBeVisible();
    expect(screen.getByText("Target: $1000")).toBeVisible();
    expect(screen.queryByText("$0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("progress-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("status-badge")).not.toBeInTheDocument();
  });
});

describe("GoalListItem target date labels", () => {
  function targetLabel(date: Date) {
    return "Target: " + date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  it("shows the entered April 1 DATE even when progress is unavailable", () => {
    render(<GoalListItem goal={{
      ...mockSaveUpGoal, targetDate: "2026-04-01", currentAmount: null, progressAvailability: "unavailable",
    }} />);

    expect(screen.getByText("Progress unavailable")).toBeVisible();
    expect(screen.getByText(/^Target: [$]1000$/)).toBeVisible();
    expect(screen.getByText(targetLabel(new Date(2026, 3, 1, 12)))).toBeVisible();
  });

  it.each([
    { kind: "null", overrides: { targetDate: null } },
    { kind: "absent", overrides: {} },
  ] satisfies Array<{ kind: string; overrides: Partial<Goal> }>)(
    "omits the date label while the visible target amount remains for a $kind target date",
    ({ overrides }) => {
      render(<GoalListItem goal={{
        ...mockSaveUpGoal, ...overrides, currentAmount: null, progressAvailability: "unavailable",
      }} />);

      expect(screen.getByText("Progress unavailable")).toBeVisible();
      expect(screen.getByText(/^Target: [$]1000$/)).toBeVisible();
      expect(screen.getAllByText(/^Target:/)).toHaveLength(1);
    },
  );

  it("preserves viewer-local day formatting for a target timestamp", () => {
    render(<GoalListItem goal={{ ...mockSaveUpGoal, targetDate: "2026-04-01T00:30:00.000Z" }} />);

    const instant = new Date(Date.UTC(2026, 3, 1, 0, 30));
    expect(screen.getByText(targetLabel(instant))).toBeVisible();
  });
});
