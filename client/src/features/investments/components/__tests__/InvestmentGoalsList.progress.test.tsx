import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GoalWire } from "@/features/goals/goalMoney";
import { apiCall } from "@/lib/api";
import { InvestmentGoalsList } from "../InvestmentGoalsList";

vi.mock("@/lib/api", () => ({ apiCall: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "ZMW" } }),
}));
vi.mock("@/features/goals/components/GoalCreationWizard", () => ({
  GoalCreationWizard: () => null,
}));

const goal: GoalWire = {
  id: "investment-goal",
  householdId: "household",
  name: "Retirement",
  type: "investment",
  currency: "USD",
  targetAmount: { amount: "500.00", currency: "USD" },
  currentAmount: { amount: "0.00", currency: "USD" },
  progressAvailability: "available",
  status: "on_track",
  isCompleted: false,
  isArchived: false,
  startDate: "2026-10-01",
  createdAt: "2026-10-01",
  updatedAt: "2026-10-01",
};

function renderGoal(overrides: Partial<GoalWire> = {}) {
  vi.mocked(apiCall).mockResolvedValueOnce({ success: true, data: [{ ...goal, ...overrides }] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <InvestmentGoalsList />
    </QueryClientProvider>,
  );
}

describe("InvestmentGoalsList progress", () => {
  it.each([
    { reason: "the server marks progress unavailable", overrides: {
      progressAvailability: "unavailable", currentAmount: { amount: "25.00", currency: "USD" },
    } },
    { reason: "the current amount is null", overrides: { currentAmount: null } },
    { reason: "the current amount currency differs", overrides: {
      currentAmount: { amount: "25.00", currency: "ZMW" },
    } },
  ] satisfies Array<{ reason: string; overrides: Partial<GoalWire> }>)(
    "withholds the supplied status when $reason",
    async ({ overrides }) => {
      renderGoal(overrides);

      expect(await screen.findByText("Progress unavailable")).toBeVisible();
      expect(screen.getByText("— / $500.00")).toBeVisible();
      expect(screen.queryByText("on track", { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    },
  );

  it("shows genuinely available zero progress with its status", async () => {
    renderGoal();

    expect(await screen.findByText("0.0% Funded")).toBeVisible();
    expect(screen.getByText("$0.00 / $500.00")).toBeVisible();
    expect(screen.getByText("on track", { exact: true })).toBeVisible();
    expect(screen.getByRole("progressbar")).toBeVisible();
  });
});
