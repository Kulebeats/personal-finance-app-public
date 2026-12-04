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

describe("InvestmentGoalsList target date labels", () => {
  it("shows the entered April 1 DATE even when progress is unavailable", async () => {
    renderGoal({ targetDate: "2026-04-01", currentAmount: null, progressAvailability: "unavailable" });

    expect(await screen.findByText("Progress unavailable")).toBeVisible();
    expect(screen.getByText("— / $500.00")).toBeVisible();
    expect(screen.getByText("Target: " + new Date(2026, 3, 1, 12).toLocaleDateString())).toBeVisible();
  });

  it.each([
    { kind: "null", overrides: { targetDate: null } },
    { kind: "absent", overrides: {} },
  ] satisfies Array<{ kind: string; overrides: Partial<GoalWire> }>)(
    "omits the date label while the visible target amount remains for a $kind target date",
    async ({ overrides }) => {
      renderGoal({ ...overrides, currentAmount: null, progressAvailability: "unavailable" });

      expect(await screen.findByText("Progress unavailable")).toBeVisible();
      expect(screen.getByText("— / $500.00")).toBeVisible();
      expect(screen.queryByText(/^Target:/)).not.toBeInTheDocument();
    },
  );

  it("preserves viewer-local day formatting for a target timestamp", async () => {
    renderGoal({ targetDate: "2026-04-01T00:30:00.000Z" });

    expect(await screen.findByText("0.0% Funded")).toBeVisible();
    const instant = new Date(Date.UTC(2026, 3, 1, 0, 30));
    expect(screen.getByText("Target: " + instant.toLocaleDateString())).toBeVisible();
  });
});
