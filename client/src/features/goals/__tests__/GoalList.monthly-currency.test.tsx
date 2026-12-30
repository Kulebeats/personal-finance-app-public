import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
const goalListKey = goalKeys.list({ includeArchived: false, includeCompleted: true });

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

function withUnavailableProgress(goal: GoalWire): GoalWire {
  return {
    ...goal,
    progressAvailability: "unavailable",
    currentAmount: null,
    targetAmount: goal.type === "pay_down" ? null : goal.targetAmount,
    originalBalance: null,
    monthlyProjection: null,
    projectedCompletionDate: null,
    linkedAccountId: null,
    debtAccountId: null,
    status: null,
    isCompleted: null,
    completedAt: null,
  };
}

function summaryForRows(rows: GoalWire[], householdCurrency: FixtureCurrency): GoalsSummaryResponse {
  // Summary amounts use household currency. List amounts keep the goal's own currency.
  const saveUp = rows.filter(goal => goal.type === "save_up");
  const payDown = rows.filter(goal => goal.type === "pay_down");
  const visibleSavings = saveUp.filter(goal => goal.progressAvailability === "available");
  const visibleDebts = payDown.filter(goal => goal.progressAvailability === "available");
  const summaryRates = { ZMW: 1, USD: 20 };
  const householdTotal = (goals: GoalWire[], field: "currentAmount" | "targetAmount" | "originalBalance") =>
    goals.reduce((sum, goal) => {
      const value = goal[field];
      if (value == null || typeof value !== "object" || (value.currency !== "ZMW" && value.currency !== "USD")) {
        throw new Error("Invalid visible goal summary fixture: " + goal.name);
      }
      return sum + Number(value.amount) * summaryRates[value.currency] / summaryRates[householdCurrency];
    }, 0);
  const totalSaved = householdTotal(visibleSavings, "currentAmount");
  const totalTarget = householdTotal(visibleSavings, "targetAmount");
  const totalDebt = householdTotal(visibleDebts, "currentAmount");
  const totalOriginal = householdTotal(visibleDebts, "originalBalance");
  return {
    saveUp: {
      total: saveUp.length, onTrack: visibleSavings.length, behind: 0, atRisk: 0, completed: 0,
      totalSaved: money(totalSaved.toFixed(2), householdCurrency),
      totalTarget: money(totalTarget.toFixed(2), householdCurrency),
      overallProgress: totalTarget === 0 ? 0 : Math.round(100 * totalSaved / totalTarget),
    },
    payDown: {
      total: payDown.length, onTrack: visibleDebts.length, behind: 0,
      totalDebt: money(totalDebt.toFixed(2), householdCurrency),
      totalPaid: money((totalOriginal - totalDebt).toFixed(2), householdCurrency),
      projectedInterest: money("0.00", householdCurrency),
    },
    recentActivity: [],
    upcomingMilestones: [],
  };
}

function success(data: unknown) {
  return Response.json({ success: true, data });
}

function renderGoals(
  firstCurrency: FixtureCurrency,
  secondCurrency: FixtureCurrency,
  householdCurrency: FixtureCurrency = "ZMW",
  mapGoal: (goal: GoalWire) => GoalWire | GoalWire[] = goal => goal,
  handleRequest?: (path: string, data: unknown) => Response | Promise<Response> | undefined,
) {
  const rows = goalRows(firstCurrency, secondCurrency).flatMap(mapGoal);
  const responses = new Map<string, unknown>([
    ["/api/goals?includeCompleted=true", rows],
    ["/api/goals/summary", summaryForRows(rows, householdCurrency)],
    ["/api/goals/available-funds", []],
    ["/api/settings/display", { settings: { userId: "synthetic-viewer", currency: "ZMW", numberFormat: "US" } }],
  ]);

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = input instanceof Request ? input.url : String(input);
    if (!responses.has(path)) throw new Error("Unexpected fixture request " + path);
    const data = responses.get(path);
    return handleRequest?.(path, data) ?? success(data);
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

function activeSummary(client: QueryClient) {
  const queries = client.getQueryCache().findAll({ queryKey: goalKeys.summary(), type: "active" });
  expect(queries).toHaveLength(1);
  return queries[0];
}

function expectNoVisibleAmount(card: ReturnType<typeof within>, amount: string | RegExp) {
  for (const element of card.queryAllByText(amount, { exact: true })) {
    expect(element).not.toBeVisible();
  }
}

function expectPartialMonthlyTotals(panel: HTMLElement, label: string, expectedAmounts: string[]) {
  const content = monthlyCard(panel, label);
  const amounts = content.queryAllByText(/^-?(?:K|\$|ZMW|USD)\s*\d[\d,.]*$/);
  expect(amounts).toHaveLength(expectedAmounts.length);
  for (const expected of expectedAmounts) {
    expect(content.getByText(expected, { exact: true })).toBeVisible();
  }
  expect(content.getByText("Combined total unavailable", { exact: true })).toBeVisible();
}

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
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

  function expectUnavailableInput(client: QueryClient, name: string, currency: FixtureCurrency, enteredAmount: string) {
    const goals = client.getQueryData<Goal[]>(goalKeys.list({ includeArchived: false, includeCompleted: true }));
    expect(goals).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name, currency, progressAvailability: "unavailable", currentAmount: null,
        [field]: field === "monthlyProjection" ? null : enteredAmount,
      }),
    ]));
  }

  function expectVisibleInput(client: QueryClient, name: string, currency: FixtureCurrency, amount: string) {
    const goals = client.getQueryData<Goal[]>(goalKeys.list({ includeArchived: false, includeCompleted: true }));
    expect(goals).toEqual(expect.arrayContaining([
      expect.objectContaining({ name, currency, progressAvailability: "available", [field]: amount }),
    ]));
  }

  it("shows the visible USD subtotal when a ZMW goal has unavailable progress", async () => {
    const client = renderGoals("ZMW", "USD", "ZMW", goal =>
      goal.name === firstGoal ? withUnavailableProgress(goal) : goal);
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expectUnavailableInput(client, firstGoal, "ZMW", "10.25");
    expectVisibleInput(client, secondGoal, "USD", "20.50");

    const hiddenRow = within(within(panel).getByRole("button", { name: new RegExp(firstGoal) }));
    expect(hiddenRow.getByText("Progress unavailable", { exact: true })).toBeVisible();
    expect(hiddenRow.getByText("—", { exact: true })).toBeVisible();
    if (field === "monthlyProjection") {
      expect(hiddenRow.getByText("Target: K20.25", { exact: true })).toBeVisible();
    } else {
      expect(hiddenRow.queryByText(/^Target:/)).not.toBeInTheDocument();
    }
    const visibleRow = within(within(panel).getByRole("button", { name: new RegExp(secondGoal) }));
    expect(visibleRow.getByText(field === "monthlyProjection" ? "$10.00" : "$250.00", { exact: true })).toBeVisible();
    expect(visibleRow.queryByText("Progress unavailable")).not.toBeInTheDocument();

    expectPartialMonthlyTotals(panel, card, ["$20.50"]);
  });

  it("shows both visible currency subtotals when a third goal has unavailable progress", async () => {
    const thirdGoal = "Unavailable third goal";
    const client = renderGoals("ZMW", "USD", "ZMW", goal => goal.name === firstGoal
      ? [goal, withUnavailableProgress({ ...goal, id: goal.id + "-hidden", name: thirdGoal })]
      : goal);
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expect(within(panel).getByRole("heading", { name: thirdGoal })).toBeVisible();
    expectMonthlyInputs(client, "ZMW", "USD");
    expectUnavailableInput(client, thirdGoal, "ZMW", "10.25");

    expectPartialMonthlyTotals(panel, card, ["K10.25", "$20.50"]);
  });

  it("shows unavailable without any fabricated zero when both goals have unavailable progress", async () => {
    const client = renderGoals("ZMW", "USD", "ZMW", goal =>
      goal.name === firstGoal || goal.name === secondGoal ? withUnavailableProgress(goal) : goal);
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expectUnavailableInput(client, firstGoal, "ZMW", "10.25");
    expectUnavailableInput(client, secondGoal, "USD", "20.50");
    expect(within(panel).getAllByText("Progress unavailable", { exact: true })).toHaveLength(2);

    expectPartialMonthlyTotals(panel, card, []);
  });

  it("keeps an explicit visible USD zero alongside the unavailable combined total", async () => {
    const client = renderGoals("ZMW", "USD", "ZMW", goal => {
      if (goal.name === firstGoal) return withUnavailableProgress(goal);
      if (goal.name === secondGoal) return { ...goal, [field]: money("0.00", "USD") };
      return goal;
    });
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    expectUnavailableInput(client, firstGoal, "ZMW", "10.25");
    expectVisibleInput(client, secondGoal, "USD", "0.00");

    expectPartialMonthlyTotals(panel, card, ["$0.00"]);
  });
});

describe.each([
  {
    tab: "Save Up", card: "Total Saved", firstGoal: "Rainy day", secondGoal: "Home buffer",
    amount: "20.00", nativeRowAmount: "10.00", convertedAmount: "1.00", remainingAmount: "0.50",
    selectTotal: (summary: GoalsSummaryResponse) => summary.saveUp.totalSaved,
  },
  {
    tab: "Pay Down", card: "Total Debt", firstGoal: "Car loan", secondGoal: "Credit card",
    amount: "500.00", nativeRowAmount: "250.00", convertedAmount: "25.00", remainingAmount: "12.50",
    selectTotal: (summary: GoalsSummaryResponse) => summary.payDown.totalDebt,
  },
] as const)("GoalList $card", ({
  tab, card, firstGoal, secondGoal, amount, nativeRowAmount, convertedAmount, remainingAmount, selectTotal,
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
      const summary = client.getQueryData<GoalsSummaryResponse>(activeSummary(client).queryKey);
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
      const summary = client.getQueryData<GoalsSummaryResponse>(activeSummary(client).queryKey);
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

  it("withdraws the warm total after a list refresh and ignores a late older summary", async () => {
    const withdrawnRows = goalRows("ZMW", "ZMW").map(goal =>
      goal.name === firstGoal ? withUnavailableProgress(goal) : goal);
    const requests: string[] = [];
    let finishOlder!: (response: Response) => void;
    const olderResponse = new Promise<Response>(resolve => { finishOlder = resolve; });
    let olderSnapshot: unknown;
    let summaryRequests = 0;
    let listRequests = 0;

    const client = renderGoals("ZMW", "ZMW", "USD", undefined, (path, data) => {
      requests.push(path);
      if (path === "/api/goals?includeCompleted=true" && ++listRequests === 2) {
        return success(withdrawnRows);
      }
      if (path !== "/api/goals/summary") return;
      summaryRequests += 1;
      if (summaryRequests === 2) {
        olderSnapshot = data;
        return olderResponse;
      }
      if (summaryRequests === 3) {
        return Response.json({
          success: false, error: { code: "FORBIDDEN", message: "Private fixture detail" },
        }, { status: 403 });
      }
      if (summaryRequests === 4) return success(summaryForRows(withdrawnRows, "USD"));
    });

    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    const total = monthlyCard(panel, card);
    const oldAmount = "$" + convertedAmount;
    expect(await total.findByText(oldAmount, { exact: true })).toBeVisible();

    const olderKey = activeSummary(client).queryKey;
    let olderRefresh: Promise<void> | undefined;
    act(() => {
      olderRefresh = client.invalidateQueries({ queryKey: olderKey, exact: true });
    });
    await waitFor(() => expect(summaryRequests).toBe(2));

    await act(async () => {
      await client.invalidateQueries({ queryKey: goalListKey, exact: true });
    });
    const firstRow = within(within(panel).getByRole("button", { name: new RegExp(firstGoal) }));
    expect(await firstRow.findByText("Progress unavailable", { exact: true })).toBeVisible();
    expect(total.queryByText(oldAmount, { exact: true })).not.toBeInTheDocument();
    expectPartialMonthlyTotals(panel, tab === "Save Up" ? "Monthly Projection" : "Monthly Payments", ["K20.50"]);
    expect(await total.findByRole("alert")).toHaveTextContent("Unable to load total");
    expect(total.queryByText("Private fixture detail")).not.toBeInTheDocument();

    await act(async () => {
      finishOlder(success(olderSnapshot));
      await olderRefresh;
    });
    expect(total.queryByText(oldAmount, { exact: true })).not.toBeInTheDocument();
    expect(total.getByRole("alert")).toBeVisible();

    const beforeRetry = requests.length;
    await userEvent.setup().click(total.getByRole("button", { name: "Try again" }));
    expect(await total.findByText("$" + remainingAmount, { exact: true })).toBeVisible();
    expect(total.queryByText(oldAmount, { exact: true })).not.toBeInTheDocument();
    expect(total.queryByRole("alert")).not.toBeInTheDocument();
    expect(firstRow.getByText("Progress unavailable", { exact: true })).toBeVisible();
    expect(requests.slice(beforeRetry)).toEqual(["/api/goals/summary"]);
    expect(listRequests).toBe(2);
    expect(summaryRequests).toBe(4);
  });

  it("retains the verified total during focus revalidation when the list content is unchanged", async () => {
    let listRequests = 0;
    let summaryRequests = 0;
    let finishList!: () => void;
    let finishSummary!: () => void;
    const client = renderGoals("ZMW", "ZMW", "USD", undefined, (path, data) => {
      if (path === "/api/goals?includeCompleted=true" && ++listRequests === 2) {
        return new Promise<Response>(resolve => { finishList = () => resolve(success(data)); });
      }
      if (path === "/api/goals/summary" && ++summaryRequests === 2) {
        return new Promise<Response>(resolve => { finishSummary = () => resolve(success(data)); });
      }
    });
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    const total = monthlyCard(panel, card);
    const expectedAmount = "$" + convertedAmount;
    expect(await total.findByText(expectedAmount, { exact: true })).toBeVisible();
    const acceptedList = client.getQueryData(goalListKey);
    const summaryKey = activeSummary(client).queryKey;

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await waitFor(() => {
      expect(listRequests).toBe(2);
      expect(summaryRequests).toBe(2);
      expect(client.getQueryState(goalListKey)?.fetchStatus).toBe("fetching");
      expect(client.getQueryState(summaryKey)?.fetchStatus).toBe("fetching");
      expect(total.getByText(expectedAmount, { exact: true })).toBeVisible();
      expect(total.queryByRole("status")).not.toBeInTheDocument();
    });

    await act(async () => { finishList(); });
    await waitFor(() => expect(client.getQueryState(goalListKey)?.fetchStatus).toBe("idle"));
    expect(client.getQueryData(goalListKey)).toBe(acceptedList);
    expect(activeSummary(client).queryKey).toEqual(summaryKey);
    expect(total.getByText(expectedAmount, { exact: true })).toBeVisible();

    await act(async () => { finishSummary(); });
    await waitFor(() => expect(client.getQueryState(summaryKey)?.fetchStatus).toBe("idle"));
    expect(total.getByText(expectedAmount, { exact: true })).toBeVisible();
    expect(summaryRequests).toBe(2);
    expect(listRequests).toBe(2);
  });

  it("says the total could not be loaded, not that it is being checked, while the list cannot be refreshed", async () => {
    let listRequests = 0;
    const client = renderGoals("ZMW", "ZMW", "USD", undefined, path => {
      if (path === "/api/goals?includeCompleted=true" && ++listRequests === 2) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE" } }, { status: 503 });
      }
    });
    const total = monthlyCard(await visibleGoalPanel(tab, firstGoal, secondGoal), card);
    expect(await total.findByText("$" + convertedAmount, { exact: true })).toBeVisible();

    await act(async () => {
      await client.invalidateQueries({ queryKey: goalKeys.list({ includeArchived: false, includeCompleted: true }) });
    });
    expect(await total.findByRole("alert")).toHaveTextContent("Unable to load total");
    expect(total.queryByText("Checking total…")).not.toBeInTheDocument();

    await userEvent.setup().click(total.getByRole("button", { name: "Try again" }));
    expect(await total.findByText("$" + convertedAmount, { exact: true })).toBeVisible();
    expect(total.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("retains a verified total and offers a scoped retry after a transient summary failure", async () => {
    let summaryRequests = 0;
    let listRequests = 0;
    const client = renderGoals("ZMW", "ZMW", "USD", undefined, path => {
      if (path === "/api/goals?includeCompleted=true") listRequests += 1;
      if (path === "/api/goals/summary" && ++summaryRequests === 2) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE" } }, { status: 503 });
      }
    });
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    const total = monthlyCard(panel, card);
    const expectedAmount = "$" + convertedAmount;
    expect(await total.findByText(expectedAmount, { exact: true })).toBeVisible();

    const queryKey = activeSummary(client).queryKey;
    await act(async () => {
      await client.invalidateQueries({ queryKey, exact: true });
    });
    expect(await total.findByRole("alert")).toHaveTextContent("Unable to refresh total");
    expect(total.getByText(expectedAmount, { exact: true })).toBeVisible();
    expect(within(panel).getByRole("heading", { name: firstGoal })).toBeVisible();
    expect(within(panel).getByRole("heading", { name: secondGoal })).toBeVisible();

    await userEvent.setup().click(total.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(client.getQueryState(queryKey)).toMatchObject({ status: "success", fetchStatus: "idle" });
      expect(total.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(total.getByText(expectedAmount, { exact: true })).toBeVisible();
    expect(activeSummary(client).queryKey).toEqual(queryKey);
    expect(summaryRequests).toBe(3);
    expect(listRequests).toBe(1);
  });

  it.each([401, 403, 404])("keeps a %s summary refusal latched until a current retry succeeds", async status => {
    const user = userEvent.setup();
    let summaryRequests = 0;
    let listRequests = 0;
    const client = renderGoals("ZMW", "ZMW", "USD", undefined, path => {
      if (path === "/api/goals?includeCompleted=true") listRequests += 1;
      if (path !== "/api/goals/summary") return;
      summaryRequests += 1;
      if (summaryRequests === 2 || summaryRequests === 3) {
        return Response.json({ success: false }, { status: summaryRequests === 2 ? status : 503 });
      }
    });
    const panel = await visibleGoalPanel(tab, firstGoal, secondGoal);
    const total = monthlyCard(panel, card);
    const expectedAmount = "$" + convertedAmount;
    expect(await total.findByText(expectedAmount, { exact: true })).toBeVisible();

    const queryKey = activeSummary(client).queryKey;
    const acceptedList = client.getQueryData(goalListKey);
    await act(async () => {
      await client.invalidateQueries({ queryKey, exact: true });
    });
    expect(await total.findByRole("alert")).toHaveTextContent("Unable to load total");
    expect(total.queryByText(expectedAmount, { exact: true })).not.toBeInTheDocument();
    expect(total.queryByText("API request failed")).not.toBeInTheDocument();

    await user.click(total.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(summaryRequests).toBe(3);
      expect(client.getQueryState(queryKey)).toMatchObject({
        status: "error", fetchStatus: "idle", errorUpdateCount: 2,
      });
      expect(total.getByRole("alert")).toHaveTextContent("Unable to load total");
      expect(total.queryByText(expectedAmount, { exact: true })).not.toBeInTheDocument();
    });

    await user.click(total.getByRole("button", { name: "Try again" }));
    expect(await total.findByText(expectedAmount, { exact: true })).toBeVisible();
    expect(total.queryByRole("alert")).not.toBeInTheDocument();
    expect(activeSummary(client).queryKey).toEqual(queryKey);
    expect(client.getQueryData(goalListKey)).toBe(acceptedList);
    expect(summaryRequests).toBe(4);
    expect(listRequests).toBe(1);
  });
});
