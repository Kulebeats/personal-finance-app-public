import { render, screen, within } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import GoalsWidget from "../GoalsWidget";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { useGoalsSummary } from "@/hooks/useGoals";

vi.mock("@/hooks/useGoals", () => ({
  useGoalsSummary: vi.fn(),
}));

vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "ZMW", numberFormat: "US", theme: "light" }, isLoading: false }),
}));

function renderWidget() {
  render(<SettingsProvider><GoalsWidget /></SettingsProvider>);
}

const mockedUseGoalsSummary = vi.mocked(useGoalsSummary);

describe("GoalsWidget", () => {
  const summary = {
    saveUp: {
      total: 1,
      onTrack: 1,
      behind: 0,
      atRisk: 0,
      completed: 0,
      totalSaved: { amount: "100.00", currency: "ZMW" },
      totalTarget: { amount: "500.00", currency: "ZMW" },
      overallProgress: 20,
    },
    payDown: {
      total: 1,
      totalDebt: { amount: "1000.00", currency: "ZMW" },
      totalPaid: { amount: "200.00", currency: "ZMW" },
      projectedInterest: { amount: "0.00", currency: "ZMW" },
      onTrack: 0,
      behind: 1,
    },
    recentActivity: [
      {
        goalId: "goal-42",
        goalName: "Emergency Fund",
        activityType: "contribution_added",
        amount: { amount: "50.00", currency: "ZMW" },
        createdAt: new Date().toISOString(),
      },
    ],
    upcomingMilestones: [],
  };

  it("links each recent activity item to its goal detail page (audit v2 P2)", () => {
    mockedUseGoalsSummary.mockReturnValue({
      data: summary,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useGoalsSummary>);

    renderWidget();

    const activityLink = screen.getByRole("link", {
      name: /emergency fund/i,
    });
    expect(activityLink).toHaveAttribute("href", "/goals/goal-42");
  });

  it("links each gauge to its Goals tab", () => {
    mockedUseGoalsSummary.mockReturnValue({
      data: summary,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useGoalsSummary>);

    renderWidget();

    const saveUpLink = screen.getByRole("link", { name: /save up/i });
    expect(saveUpLink).toHaveAttribute("href", "/goals");

    const payDownLink = screen.getByRole("link", { name: /pay down/i });
    expect(payDownLink).toHaveAttribute("href", "/goals?tab=pay_down");
  });

  it("keeps exact USD totals and EUR activity with a ZMW display preference", () => {
    mockedUseGoalsSummary.mockReturnValue({
      data: {
        ...summary,
        saveUp: {
          ...summary.saveUp,
          totalSaved: { amount: "9007199254740993.01", currency: "USD" },
          totalTarget: { amount: "18014398509481987.03", currency: "USD" },
        },
        payDown: {
          ...summary.payDown,
          totalPaid: { amount: "9007199254740992.00", currency: "USD" },
          // One cent above seven times the paid amount puts the ratio below 12.5%.
          totalDebt: { amount: "63050394783186944.01", currency: "USD" },
          projectedInterest: { amount: "0.00", currency: "USD" },
        },
        recentActivity: [
          {
            ...summary.recentActivity[0],
            goalId: "goal-eur",
            goalName: "Euro goal",
            amount: { amount: "9007199254740993.07", currency: "EUR" },
          },
          {
            ...summary.recentActivity[0],
            goalId: "goal-withheld",
            goalName: "Withheld amount",
            amount: null,
          },
        ],
      },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useGoalsSummary>);

    renderWidget();

    expect(screen.getByText("$9,007,199,254,740,993.01")).toBeVisible();
    expect(screen.getByText("of $18,014,398,509,481,987.03")).toBeVisible();
    expect(screen.getByText("$9,007,199,254,740,992.00")).toBeVisible();
    expect(screen.getByText("$63,050,394,783,186,944.01 remaining")).toBeVisible();
    expect(within(screen.getByRole("link", { name: /pay down/i })).getByText("12%")).toBeVisible();

    const euroActivity = screen.getByRole("link", { name: /euro goal/i });
    expect(euroActivity).toHaveAttribute("href", "/goals/goal-eur");
    expect(within(euroActivity).getByText("+€9,007,199,254,740,993.07")).toBeVisible();

    const withheldActivity = screen.getByRole("link", { name: /withheld amount/i });
    expect(withheldActivity).toHaveAttribute("href", "/goals/goal-withheld");
    expect(withheldActivity).toHaveTextContent("Contribution");
    expect(withheldActivity).not.toHaveTextContent(/[€$K]\s*\d/);
  });

  it("renders genuine zero totals in the reported currency", () => {
    mockedUseGoalsSummary.mockReturnValue({
      data: {
        ...summary,
        saveUp: {
          ...summary.saveUp,
          totalSaved: { amount: "0.00", currency: "USD" },
          totalTarget: { amount: "500.00", currency: "USD" },
          overallProgress: 0,
        },
        payDown: {
          ...summary.payDown,
          totalPaid: { amount: "0.00", currency: "USD" },
          totalDebt: { amount: "0.00", currency: "USD" },
          projectedInterest: { amount: "0.00", currency: "USD" },
        },
      },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useGoalsSummary>);

    renderWidget();

    expect(screen.getAllByText("$0.00")).toHaveLength(2);
    expect(screen.getByText("$0.00 remaining")).toBeVisible();
    expect(within(screen.getByRole("link", { name: /pay down/i })).getByText("0%")).toBeVisible();
  });
});
