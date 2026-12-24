/**
 * Goals page navigation (R12 and NEW-37)
 *
 * The dashboard's GoalsWidget (activity items) and GoalHistoryList link to
 * `/goals/:id`. The route already existed in App.tsx's router, but the
 * Goals page never read the `:id` param, so the "deep link" landed on the
 * plain goals list instead of opening the goal. This verifies the page now
 * opens GoalDetailModal for the id in the URL.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router, Route, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import Goals from "@/pages/Goals";
import GoalsWidget from "@/components/dashboard/GoalsWidget";
import type { Goal, GoalsSummaryResponse } from "@/hooks/useGoals";

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="layout">{children}</div>
  ),
}));

const mockUseGoalsData = vi.fn();
vi.mock("@/features/goals/hooks/useGoalsData", () => ({
  useGoalsData: () => mockUseGoalsData(),
  useGoalListSummary: () => ({ data: summary, checking: false, failed: false, retry: vi.fn() }),
}));

const hiddenDebt: Goal = {
  id: "debt-1", householdId: "synthetic-household", name: "Car loan", type: "pay_down", currency: "ZMW",
  currentAmount: null, targetAmount: null, progressAvailability: "unavailable", status: null,
  isCompleted: null, isArchived: false, startDate: "2026-01-01", createdAt: "2026-01-01", updatedAt: "2026-01-01",
};
const zero = { amount: "0.00", currency: "ZMW" };
const summary: GoalsSummaryResponse = {
  saveUp: {
    total: 0, onTrack: 0, behind: 0, atRisk: 0, completed: 0, totalSaved: zero, totalTarget: zero, overallProgress: 0,
  },
  payDown: { total: 1, totalDebt: zero, totalPaid: zero, projectedInterest: zero, onTrack: 0, behind: 0 },
  recentActivity: [],
  upcomingMilestones: [],
};

vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ formatCurrency: (amount: number | string) => Number(amount).toFixed(2), numberFormat: "US" }),
}));

vi.mock("@/hooks/useGoals", () => ({
  useGoalsSummary: () => ({ data: summary, isLoading: false }),
  useAvailableFunds: () => ({ data: [], isLoading: false }),
}));

vi.mock("@/features/goals/components/GoalTransferModal", () => ({
  GoalTransferModal: () => null,
}));

vi.mock("@/features/goals/components/GoalAccountsModal", () => ({
  GoalAccountsModal: () => null,
}));

vi.mock("@/features/goals/components/GoalCreationWizard", () => ({
  GoalCreationWizard: () => null,
}));

const mockGoalDetailModal = vi.fn();
vi.mock("@/features/goals/components/GoalDetailModal", () => ({
  GoalDetailModal: (props: { goalId: string; open: boolean }) => {
    mockGoalDetailModal(props);
    return props.open ? (
      <div role="dialog" aria-label="Goal detail">
        Goal detail for {props.goalId}
      </div>
    ) : null;
  },
}));

function GoalRoutes() {
  return (
    <Switch>
      <Route path="/" component={GoalsWidget} />
      <Route path="/goals" component={Goals} />
      <Route path="/goals/:id" component={Goals} />
    </Switch>
  );
}

function renderGoalsAt(initialPath: string) {
  const { hook, searchHook } = memoryLocation({ path: initialPath, record: true });
  return render(
    <Router hook={hook} searchHook={searchHook}>
      <GoalRoutes />
    </Router>,
  );
}

describe("Goals page navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseGoalsData.mockReturnValue({
      isLoading: false,
      error: null,
      saveUpGoals: [],
      payDownGoals: [hiddenDebt],
      summary,
    });
  });

  it("opens the goal detail modal for the id in the URL", async () => {
    renderGoalsAt("/goals/goal-42");

    await waitFor(() => {
      expect(screen.getByText("Goal detail for goal-42")).toBeInTheDocument();
    });
  });

  it.each(["/goals", "/goals?tab=unknown"])("opens Save Up without a detail modal for %s", path => {
    renderGoalsAt(path);

    expect(screen.getByRole("tab", { name: "Save Up", selected: true })).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens Pay Down and returns to the dashboard with browser Back", async () => {
    const user = userEvent.setup();
    const previousUrl = window.location.href;
    const previousState = window.history.state;
    window.history.replaceState(null, "", "/");
    const { unmount } = render(<Router><GoalRoutes /></Router>);
    try {
      await user.click(screen.getByRole("link", { name: "View Pay Down goals" }));

      const payDown = screen.getByRole("tabpanel", { name: "Pay Down" });
      expect(screen.getByRole("tab", { name: "Pay Down", selected: true })).toBeVisible();
      expect(within(payDown).getByRole("heading", { name: "Car loan" })).toBeVisible();
      expect(within(payDown).getByText("Progress unavailable")).toBeVisible();
      expect(within(payDown).getByText("Combined total unavailable")).toBeVisible();
      expect(window.location.pathname + window.location.search).toBe("/goals?tab=pay_down");

      await user.click(screen.getByRole("tab", { name: "Save Up" }));
      expect(screen.getByRole("tab", { name: "Save Up", selected: true })).toBeVisible();
      act(() => window.history.back());
      await screen.findByRole("link", { name: "View Pay Down goals" });
      expect(window.location.pathname).toBe("/");

      await user.click(screen.getByRole("link", { name: "View all" }));
      expect(window.location.pathname + window.location.search).toBe("/goals");
      expect(screen.getByRole("tab", { name: "Save Up", selected: true })).toBeVisible();
    } finally {
      unmount();
      window.history.replaceState(previousState, "", previousUrl);
    }
  });
});
