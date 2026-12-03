import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { goalKeys, type Goal, type GoalsSummaryResponse } from "@/hooks/useGoals";
import type { GoalWire } from "../goalMoney";
import { GoalList } from "../components/GoalList";

type FixtureCurrency = "USD" | "ZMW";

const money = (amount: string, currency: FixtureCurrency = "ZMW") => ({ amount, currency });
const startDate = "2026-12-03";
const targetDate = "2027-01-03";

function goalRows(firstCurrency: FixtureCurrency, secondCurrency: FixtureCurrency): GoalWire[] {
  const common = {
    householdId: "synthetic-household",
    progressAvailability: "available",
    status: "on_track",
    isArchived: false,
    isCompleted: false,
    startDate,
    createdAt: startDate,
    updatedAt: startDate,
  } as const;

  return [
    {
      ...common, id: "save-first", type: "save_up", name: "Rainy day", currency: firstCurrency,
      goalType: "emergency_fund", targetDate,
      targetAmount: money("20.25", firstCurrency), currentAmount: money("10.00", firstCurrency),
      monthlyProjection: money("10.25", firstCurrency),
    },
    {
      ...common, id: "save-second", type: "save_up", name: "Home buffer", currency: secondCurrency,
      goalType: "home_improvement", targetDate, targetAmount: money("30.50", secondCurrency), currentAmount: money("10.00", secondCurrency),
      monthlyProjection: money("20.50", secondCurrency),
    },
    {
      ...common, id: "debt-first", type: "pay_down", name: "Car loan", currency: firstCurrency,
      goalType: "car_loan", debtAccountId: "synthetic-car-loan", targetAmount: money("0.00", firstCurrency),
      currentAmount: money("250.00", firstCurrency), originalBalance: money("500.00", firstCurrency),
      minimumPayment: money("5.00", firstCurrency), monthlyPayment: money("10.25", firstCurrency),
      interestRate: "0.00",
    },
    {
      ...common, id: "debt-second", type: "pay_down", name: "Credit card", currency: secondCurrency,
      goalType: "credit_card", debtAccountId: "synthetic-card", targetAmount: money("0.00", secondCurrency),
      currentAmount: money("250.00", secondCurrency), originalBalance: money("500.00", secondCurrency),
      minimumPayment: money("5.00", secondCurrency), monthlyPayment: money("20.50", secondCurrency),
      interestRate: "0.00",
    },
  ];
}

function renderGoals(
  firstCurrency: FixtureCurrency,
  secondCurrency: FixtureCurrency,
  householdCurrency: FixtureCurrency = "ZMW",
  mapGoal: (goal: GoalWire) => GoalWire = goal => goal,
) {
  // Summary amounts use household currency. List amounts keep the goal's own currency.
  const summaryRates = { ZMW: 1, USD: 20 };
  const firstRate = summaryRates[firstCurrency] / summaryRates[householdCurrency];
  const secondRate = summaryRates[secondCurrency] / summaryRates[householdCurrency];
  const totalSaved = 10 * (firstRate + secondRate);
  const totalTarget = 20.25 * firstRate + 30.50 * secondRate;
  const totalDebt = 250 * (firstRate + secondRate);
  const summary: GoalsSummaryResponse = {
    saveUp: {
      total: 2, onTrack: 2, behind: 0, atRisk: 0, completed: 0,
      totalSaved: money(totalSaved.toFixed(2), householdCurrency),
      totalTarget: money(totalTarget.toFixed(2), householdCurrency),
      overallProgress: Math.round(100 * totalSaved / totalTarget),
    },
    payDown: {
      total: 2, onTrack: 2, behind: 0,
      totalDebt: money(totalDebt.toFixed(2), householdCurrency),
      totalPaid: money(totalDebt.toFixed(2), householdCurrency),
      projectedInterest: money("0.00", householdCurrency),
    },
    recentActivity: [],
    upcomingMilestones: [],
  };
  const responses = new Map<string, unknown>([
    ["/api/goals?includeCompleted=true", goalRows(firstCurrency, secondCurrency).map(mapGoal)],
    ["/api/goals/summary", summary],
    ["/api/goals/available-funds", []],
    ["/api/settings/display", { settings: { userId: "synthetic-viewer", currency: "ZMW", numberFormat: "US" } }],
  ]);

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = input instanceof Request ? input.url : String(input);
    if (!responses.has(path)) throw new Error("Unexpected fixture request " + path);
    return Response.json({ success: true, data: responses.get(path) });
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsProvider>
        <GoalList onGoalClick={vi.fn()} onNewGoal={vi.fn()} onOpenTransfer={vi.fn()} onOpenAccounts={vi.fn()} />
      </SettingsProvider>
    </QueryClientProvider>,
  );
  return client;
}

async function visibleGoalPanel(tab: string, firstGoal: string, secondGoal: string) {
  await userEvent.setup().click(screen.getByRole("tab", { name: tab }));
  const panel = await screen.findByRole("tabpanel", { name: tab });
  const rowContent = within(panel);
  expect(await rowContent.findByRole("heading", { name: firstGoal })).toBeVisible();
  expect(rowContent.getByRole("heading", { name: secondGoal })).toBeVisible();
  return panel;
}

function monthlyCard(panel: HTMLElement, label: string) {
  const labelElement = within(panel).getByText(label, { exact: true });
  expect(labelElement).toBeVisible();
  const card = labelElement.parentElement;
  if (!card) throw new Error("Monthly card label has no parent: " + label);
  return within(card);
}

function expectNoVisibleAmount(card: ReturnType<typeof within>, amount: string | RegExp) {
  for (const element of card.queryAllByText(amount, { exact: true })) {
    expect(element).not.toBeVisible();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  {
    tab: "Save Up", card: "Monthly Projection", field: "monthlyProjection",
    firstGoal: "Rainy day", secondGoal: "Home buffer",
  },
  {
    tab: "Pay Down", card: "Monthly Payments", field: "monthlyPayment",
    firstGoal: "Car loan", secondGoal: "Credit card",
  },
] as const)("GoalList $card", ({ tab, card, field, firstGoal, secondGoal }) => {
  function expectMonthlyInputs(client: QueryClient, firstCurrency: FixtureCurrency, secondCurrency: FixtureCurrency) {
    const goals = client.getQueryData<Goal[]>(goalKeys.list({ includeArchived: false, includeCompleted: true }));
    expect(goals).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: firstGoal, currency: firstCurrency, [field]: "10.25", progressAvailability: "available",
      }),
      expect.objectContaining({
        name: secondGoal, currency: secondCurrency, [field]: "20.50", progressAvailability: "available",
      }),
    ]));
  }

  it("renders the K30.75 total for two visible ZMW rows", async () => {
    const client = renderGoals("ZMW", "ZMW");
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expectMonthlyInputs(client, "ZMW", "ZMW");
    const content = monthlyCard(panel, card);
    expect(content.getByText("K30.75", { exact: true })).toBeVisible();
  });

  it("does not present 10.25 ZMW plus 20.50 USD as a single unconverted 30.75", async () => {
    const client = renderGoals("ZMW", "USD");
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expectMonthlyInputs(client, "ZMW", "USD");
    const content = monthlyCard(panel, card);
    expectNoVisibleAmount(content, /^(?:(?:K|\$|ZMW|USD)\s*30\.75|30\.75\s*(?:K|\$|ZMW|USD))$/);
    expect(content.getByText("K10.25", { exact: true })).toBeVisible();
    expect(content.getByText("$20.50", { exact: true })).toBeVisible();
  });

  it("does not label two native USD amounts as K30.75 with ZMW display settings", async () => {
    const client = renderGoals("USD", "USD");
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expectMonthlyInputs(client, "USD", "USD");
    const content = monthlyCard(panel, card);
    expectNoVisibleAmount(content, "K30.75");
    expect(content.getByText("$30.75", { exact: true })).toBeVisible();
  });

  it("shows an explicit USD zero without adding a subtotal for an absent ZMW amount", async () => {
    const client = renderGoals("USD", "ZMW", "ZMW", goal => {
      if (goal.name === firstGoal) return { ...goal, [field]: money("0.00", "USD") };
      if (goal.name === secondGoal) return { ...goal, [field]: null };
      return goal;
    });
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);

    const goals = client.getQueryData<Goal[]>(goalKeys.list({ includeArchived: false, includeCompleted: true }));
    expect(goals).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: firstGoal, currency: "USD", [field]: "0.00", progressAvailability: "available",
      }),
      expect.objectContaining({
        name: secondGoal, currency: "ZMW", [field]: null, progressAvailability: "available",
      }),
    ]));

    const content = monthlyCard(panel, card);
    expect(content.getByText("$0.00", { exact: true })).toBeVisible();
    expect(content.queryByText("K0.00", { exact: true })).not.toBeInTheDocument();
  });
});

describe.each([
  {
    tab: "Save Up", card: "Total Saved", firstGoal: "Rainy day", secondGoal: "Home buffer",
    amount: "20.00", nativeRowAmount: "10.00", convertedAmount: "1.00",
    selectTotal: (summary: GoalsSummaryResponse) => summary.saveUp.totalSaved,
  },
  {
    tab: "Pay Down", card: "Total Debt", firstGoal: "Car loan", secondGoal: "Credit card",
    amount: "500.00", nativeRowAmount: "250.00", convertedAmount: "25.00",
    selectTotal: (summary: GoalsSummaryResponse) => summary.payDown.totalDebt,
  },
] as const)("GoalList $card", ({
  tab, card, firstGoal, secondGoal, amount, nativeRowAmount, convertedAmount, selectTotal,
}) => {
  it.each([
    { householdCurrency: "ZMW", visibleTotal: "K" + amount },
    { householdCurrency: "USD", visibleTotal: "$" + amount },
  ] as const)("renders the $householdCurrency household total with ZMW display settings", async ({
    householdCurrency, visibleTotal,
  }) => {
    const client = renderGoals(householdCurrency, householdCurrency, householdCurrency);
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);

    await waitFor(() => {
      const summary = client.getQueryData<GoalsSummaryResponse>(goalKeys.summary());
      expect(summary && selectTotal(summary)).toEqual(money(amount, householdCurrency));
      expect(client.getQueryData(["displaySettings"])).toMatchObject({ currency: "ZMW" });
    });

    const label = within(panel).getByText(card, { exact: true });
    expect(label).toBeVisible();
    const container = label.parentElement;
    if (!container) throw new Error("Summary card has no container");
    expect(await within(container).findByText(visibleTotal, { exact: true })).toBeVisible();
  });

  it("shows the converted USD household total for visible ZMW goals", async () => {
    const client = renderGoals("ZMW", "ZMW", "USD");
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);

    const goals = client.getQueryData<Goal[]>(goalKeys.list({ includeArchived: false, includeCompleted: true }));
    const nativeRows = [firstGoal, secondGoal].map(name =>
      expect.objectContaining({
        name, currency: "ZMW", currentAmount: nativeRowAmount, progressAvailability: "available",
      }),
    );
    expect(goals).toEqual(expect.arrayContaining(nativeRows));
    await waitFor(() => {
      const summary = client.getQueryData<GoalsSummaryResponse>(goalKeys.summary());
      expect(summary && selectTotal(summary)).toEqual(money(convertedAmount, "USD"));
      expect(client.getQueryData(["displaySettings"])).toMatchObject({ currency: "ZMW" });
    });

    const label = within(panel).getByText(card, { exact: true });
    expect(label).toBeVisible();
    const container = label.parentElement;
    if (!container) throw new Error("Summary card has no container");
    const content = within(container);

    const totals = await content.findAllByText("$" + convertedAmount, { exact: true });
    expect(totals).toHaveLength(1);
    expect(totals[0]).toBeVisible();
    for (const competing of [
      "K" + convertedAmount,
      "K" + amount, "$" + amount,
      "K" + nativeRowAmount, "$" + nativeRowAmount,
    ]) {
      expect(content.queryByText(competing, { exact: true })).not.toBeInTheDocument();
    }
  });
});
