import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { budgetKeys, useUpdateBudgetSettings, type BudgetForecastData, type BudgetSettings, type BudgetWithProgress } from "@/hooks/useBudgets";
import { unavailableBudgetsKey } from "@/hooks/useUnavailableBudgets";
import { protectedFetch } from "@/lib/protected-fetch";
import * as csrf from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import Budget from "@/pages/Budget";

const mocks = vi.hoisted(() => ({
  move: vi.fn(),
  forecast: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  toast: vi.fn(),
  forecastData: undefined as BudgetForecastData | undefined,
  householdCurrency: "ZMW" as string | undefined,
  categories: {
    groups: [{ id: "food", name: "Food", type: "expense", budgetMode: "by_category", isArchived: false }],
    categories: [
      { id: "dining", groupId: "food", name: "Dining", includeInBudget: true, isArchived: false },
      { id: "groceries", groupId: "food", name: "Groceries", includeInBudget: true, isArchived: false },
    ],
  },
}));

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn<typeof protectedFetch>() }));
vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ lifetime: null, status: null }) }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ currency: "ZMW", formatCurrency: (amount: number) => "ZMW " + amount.toFixed(2) }),
}));
vi.mock("@/hooks/use-settings", () => ({
  useHousehold: () => ({ data: { household: { id: "household", currency: mocks.householdCurrency } } }),
  useCategories: () => ({ data: mocks.categories, isLoading: false }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/hooks/useGoals", () => ({ useGoals: () => ({ data: undefined }) }));
vi.mock("../hooks/useBudgetCategoryHistory", () => ({
  useBudgetCategoryHistory: () => ({
    points: [], isLoading: false, isError: false, hasData: false, average: null,
  }),
}));
vi.mock("@/hooks/useBudgets", async (original) => ({
  ...await original<typeof import("@/hooks/useBudgets")>(),
  useBudgetForecast: () => ({ data: mocks.forecastData, isLoading: false }),
  useCreateBudget: () => ({ mutate: mocks.create, isPending: false }),
  useUpdateBudget: () => ({ mutate: mocks.update, isPending: false }),
  useMoveBudgetAmount: () => ({ mutate: mocks.move, isPending: false }),
  useUpdateBudgetForecast: () => ({ mutate: mocks.forecast, isPending: false }),
}));

const periodDay = (month: number) => month === 3 ? "UTC:2026-03-31" : "Africa/Lusaka:2026-04-01";
const periodProgressKey = (year: number, month: number) => [...budgetKeys.progress(year, month), periodDay(month)] as const;
const periodUnavailableKey = (year: number, month: number) => [...unavailableBudgetsKey(year, month), periodDay(month)] as const;

let client: QueryClient;
let operation: OperationLifetime;

function setCategoryBudgetSettings(defaultApplyScope: BudgetSettings["defaultApplyScope"] = "this_month") {
  client.setQueryData<BudgetSettings>(budgetKeys.settings(), { budgetSystem: "category", defaultApplyScope });
}

function progress(id: string, name: string, amount: string): BudgetWithProgress {
  return {
    id: id + "-budget",
    name,
    householdId: "household",
    categoryId: id,
    categoryGroupId: null,
    amount: { amount, currency: "ZMW" },
    spent: { amount: "0.00", currency: "ZMW" },
    remaining: { amount, currency: "ZMW" },
    percentUsed: 0,
    period: "monthly",
    rolloverEnabled: false,
    isActive: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.householdCurrency = "ZMW";
  mocks.forecastData = undefined;
  vi.mocked(protectedFetch).mockReset().mockImplementation(async (input) => {
    throw new Error("Unexpected request " + String(input));
  });
  operation = createOperationLifetime({ subject: "member", household: "household" });
  activateOperationLifetime(operation);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-31T22:30:00Z"));
  setCalendarTimeZone("UTC");
  setHouseholdCalendarTimeZone(null);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  setCategoryBudgetSettings();

  const groceries = progress("groceries", "Groceries", "900.00");
  client.setQueryData(periodProgressKey(2026, 3), [progress("dining", "Dining", "500.00"), groceries]);
  client.setQueryData(periodProgressKey(2026, 4), [progress("dining", "Dining", "800.00"), groceries]);
});

afterEach(async () => {
  cleanup();
  mocks.categories.groups[0].name = "Food";
  client.clear();
  retireOperationLifetime(operation);
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  vi.useRealTimers();
  await Promise.resolve();
});

function budgetTree() {
  return <QueryClientProvider client={client}><Budget /></QueryClientProvider>;
}

function mountMarch() {
  const view = render(budgetTree());
  expect(screen.getByRole("heading", { name: "March 2026" })).toBeInTheDocument();
  expect(screen.getByLabelText("Budget amount for Dining")).toHaveValue("500");
  return view;
}

async function publishHouseholdZone() {
  await act(async () => { setHouseholdCalendarTimeZone("Africa/Lusaka"); });
  expect(screen.getByRole("heading", { name: "April 2026" })).toBeInTheDocument();
  expect(screen.getByLabelText("Budget amount for Dining")).toHaveValue("800");
}

async function fillMoveMoney() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Move money for Dining/ }));
  await user.click(screen.getByLabelText("To", { selector: "button" }));
  await user.click(await screen.findByRole("option", { name: "Groceries" }));
  expect(screen.getByRole("radio", { name: /This month only/ })).toBeChecked();
  fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "50.00" } });
  expect(screen.getByRole("button", { name: "Move" })).toBeEnabled();
}

it("retires a March Move Money draft before it can send to cached April", async () => {
  mountMarch();
  await fillMoveMoney();

  await publishHouseholdZone();

  const staleMove = screen.queryByRole("button", { name: "Move" });
  if (staleMove) fireEvent.click(staleMove);
  expect(mocks.move).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Move money" })).not.toBeInTheDocument();

  await fillMoveMoney();
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  expect(mocks.move).toHaveBeenCalledTimes(1);
  expect(mocks.move).toHaveBeenCalledWith({
    fromBudgetId: "dining-budget",
    toBudgetId: "groceries-budget",
    amount: { amount: "50", currency: "ZMW" },
    applyScope: "this_month",
    year: 2026,
    month: 4,
    months: undefined,
  }, expect.anything());
});

const settingsKey = budgetKeys.settings();
const categorySettings: BudgetSettings = { budgetSystem: "category", defaultApplyScope: "this_month" };
const diningMove = { name: /^Move money for Dining.*over budget/ };
const moveDialog = { name: "Move money" };

function seedOverspentDining() {
  // This by-category group keeps Dining's regular budget row even when the page falls back to Flex.
  mocks.categories.groups[0].name = "Non-Monthly Food";
  client.setQueryData(periodProgressKey(2026, 3), [
    { ...progress("dining", "Dining", "500.00"), spent: { amount: "575.50", currency: "ZMW" },
      remaining: { amount: "-75.50", currency: "ZMW" }, percentUsed: 115.1 },
    progress("groceries", "Groceries", "900.00"),
    { ...progress("flexible", "Flexible", "650.00"), categoryId: null, isFlexBucket: true },
  ]);
}

function holdBudgetSettingsRead(allowWrite = false) {
  let releaseSettings!: (response: Response) => void;
  let settingsReply = new Promise<Response>(resolve => { releaseSettings = resolve; });
  const success = () => Response.json({ success: true, data: categorySettings });
  vi.mocked(protectedFetch).mockImplementation(async (input, init) => {
    if (input === "/api/budgets/settings") {
      if ((init?.method ?? "GET") === "GET") return settingsReply;
      if (allowWrite && init?.method === "PUT") {
        expect(JSON.parse(String(init.body))).toEqual(categorySettings);
        return success();
      }
    }
    throw new Error("Unexpected request " + String(input));
  });
  return {
    fail: () => act(async () => { releaseSettings(Response.json({ success: false }, { status: 503 })); }),
    recover: (state: "pending" | "error") => act(async () => {
      if (state === "pending") {
        releaseSettings(success());
      } else {
        settingsReply = Promise.resolve(success());
        await client.refetchQueries({ queryKey: settingsKey, exact: true });
      }
    }),
  };
}

async function tryUnconfirmedMove(user: ReturnType<typeof userEvent.setup>, reopen = true) {
  if (reopen) {
    const opener = screen.queryByRole("button", diningMove);
    if (opener) await user.click(opener);
  }
  const dialog = screen.queryByRole("dialog", moveDialog);
  if (dialog) await user.click(within(dialog).getByRole("button", { name: "Move" }));
  expect(mocks.move).not.toHaveBeenCalled();
  if (dialog) await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
}

async function expectDeliberateCategoryMove(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(client.getQueryState(settingsKey)).toMatchObject({ status: "success", data: categorySettings }));
  expect(await screen.findByRole("button", { name: "Non-Monthly Food budget group, expanded" })).toBeVisible();
  await user.click(await screen.findByRole("button", diningMove));
  const confirmed = within(screen.getByRole("dialog", moveDialog));
  const submit = confirmed.getByRole("button", { name: "Move" });
  await user.click(submit);
  expect(mocks.move).not.toHaveBeenCalled();
  await user.click(confirmed.getByLabelText("From", { selector: "button" }));
  expect(screen.queryByRole("option", { name: "Flexible" })).not.toBeInTheDocument();
  await user.click(await screen.findByRole("option", { name: "Groceries" }));
  await user.click(submit);
  expect(mocks.move).toHaveBeenCalledExactlyOnceWith({
    fromBudgetId: "groceries-budget", toBudgetId: "dining-budget", amount: { amount: "75.5", currency: "ZMW" },
    applyScope: "this_month", year: 2026, month: 3, months: undefined,
  }, expect.anything());
}

it.each(["pending", "error"] as const)(
  "requires confirmed settings and an explicit source for overspent Dining after an initial %s settings read",
  async (initialStatus) => {
    client.removeQueries({ queryKey: settingsKey, exact: true });
    seedOverspentDining();
    const settingsRead = holdBudgetSettingsRead();
    render(budgetTree());
    await waitFor(() => expect(client.getQueryState(settingsKey)).toMatchObject({ status: "pending", fetchStatus: "fetching" }));
    if (initialStatus === "error") await settingsRead.fail();
    await waitFor(() => expect(client.getQueryState(settingsKey)).toMatchObject({ status: initialStatus, data: undefined }));
    expect(await screen.findByRole("button", { name: /^Dining budget category, .*575\.50 spent/ })).toBeVisible();
    const user = userEvent.setup();
    await tryUnconfirmedMove(user);
    await settingsRead.recover(initialStatus);
    await expectDeliberateCategoryMove(user);
  },
);

it.each(["pending", "error"] as const)(
  "blocks a prefilled Flex move while the settings refetch after a save is %s",
  async (refetchStatus) => {
    const previousSettings: BudgetSettings = { budgetSystem: "flex", defaultApplyScope: "all_future" };
    client.setQueryData(settingsKey, previousSettings);
    seedOverspentDining();
    const settingsRead = holdBudgetSettingsRead(true);
    render(budgetTree());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", diningMove));
    const draft = within(screen.getByRole("dialog", moveDialog));
    expect(draft.getByLabelText("From", { selector: "button" })).toHaveTextContent("Flexible");
    expect(draft.getByRole("radio", { name: /All future months/ })).toBeChecked();
    expect(draft.getByRole("button", { name: "Move" })).toBeEnabled();
    expect(client.getQueryState(settingsKey)).toMatchObject({ isInvalidated: false, fetchStatus: "idle", data: previousSettings });

    // A settings save through the real hook invalidates the shared cache while the other editor is open.
    const { result } = renderHook(useUpdateBudgetSettings, {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    const token = vi.spyOn(csrf, "getCsrfToken").mockResolvedValue("budget-settings-test-token");
    try {
      await act(async () => { expect(await result.current.mutateAsync(categorySettings)).toEqual(categorySettings); });
    } finally {
      token.mockRestore();
    }
    await waitFor(() => expect(client.getQueryState(settingsKey)).toMatchObject({
      status: "success", fetchStatus: "fetching", isInvalidated: true, data: previousSettings,
    }));
    if (refetchStatus === "error") {
      await settingsRead.fail();
      await waitFor(() => expect(client.getQueryState(settingsKey)).toMatchObject({
        status: "error", fetchStatus: "idle", isInvalidated: true, data: previousSettings,
      }));
    }
    await tryUnconfirmedMove(user, false);
    await tryUnconfirmedMove(user);
    await settingsRead.recover(refetchStatus);
    await expectDeliberateCategoryMove(user);
  },
);

it.each([
  { state: "confirmed", invalidate: false },
  { state: "invalidated", invalidate: true },
])("checks $state settings when submitting a prefilled Flex move in the same turn", async ({ invalidate }) => {
  const previousSettings: BudgetSettings = { budgetSystem: "flex", defaultApplyScope: "all_future" };
  client.setQueryData(settingsKey, previousSettings);
  seedOverspentDining();
  render(budgetTree());
  await userEvent.click(await screen.findByRole("button", diningMove));
  const draft = within(screen.getByRole("dialog", moveDialog));
  expect(draft.getByLabelText("From", { selector: "button" })).toHaveTextContent("Flexible");
  expect(draft.getByRole("radio", { name: /All future months/ })).toBeChecked();
  const submit = draft.getByRole("button", { name: "Move" });

  act(() => {
    if (invalidate) void client.invalidateQueries({ queryKey: settingsKey, exact: true, refetchType: "none" });
    expect(client.getQueryState(settingsKey)).toMatchObject({
      status: "success", fetchStatus: "idle", isInvalidated: invalidate, data: previousSettings,
    });
    // Click the already-rendered control before the observer can apply the invalidation.
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
  });

  if (invalidate) {
    expect(mocks.move).not.toHaveBeenCalled();
  } else {
    expect(mocks.move).toHaveBeenCalledExactlyOnceWith({
      fromBudgetId: "flexible-budget", toBudgetId: "dining-budget", amount: { amount: "75.5", currency: "ZMW" },
      applyScope: "all_future", year: 2026, month: 3, months: 12,
    }, expect.anything());
  }
});

it("updates the selected sibling budget and follows through on its forecast only", () => {
  setCategoryBudgetSettings("all_future");
  const selected = progress("dining", "Dining", "500.00");
  const sibling = { ...progress("dining", "Dining", "275.00"), id: "month-only-parent" };
  client.setQueryData(periodProgressKey(2026, 3), [sibling, selected]);
  mountMarch();

  const chooser = openBudgetChooser();
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
    id: selected.id, data: { amount: { amount: "525.00", currency: "ZMW" } }, deferSuccess: true,
  }, expect.anything());
  act(() => mocks.update.mock.calls[0][1].onSuccess(selected));

  expect(mocks.forecast).toHaveBeenCalledExactlyOnceWith({
    id: selected.id,
    data: { year: 2026, month: 3, amount: { amount: "525.00", currency: "ZMW" }, applyScope: "all_future", months: 12 },
    reportPartialFailure: true,
  }, expect.anything());
});

it.each([
  { changed: "identity", newer: { id: "replacement" } },
  { changed: "denomination", newer: { amount: { amount: "500.00", currency: "USD" } } },
])("refuses the first write if the selected $changed changed while the chooser was open", async ({ newer }) => {
  setCategoryBudgetSettings("all_future");
  mountMarch();
  const chooser = openBudgetChooser();
  act(() => {
    client.setQueryData(periodProgressKey(2026, 3), [{ ...progress("dining", "Dining", "500.00"), ...newer }]);
  });
  await waitFor(() => expect(screen.getByLabelText("Budget amount for Dining")).toHaveValue("500"));

  fireEvent.click(chooser.getByRole("button", { name: "Save" }));
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.forecast).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: "Budget not saved", description: expect.stringMatching(/budget changed.*reopen/i),
  }));
});

it("Enter opens only Edit Budget, and Cancel restores only that draft without committing it on blur", async () => {
  mountMarch();
  const dining = screen.getByLabelText("Budget amount for Dining");
  const groceries = screen.getByLabelText("Budget amount for Groceries");
  fireEvent.change(groceries, { target: { value: "950" } });
  act(() => dining.focus());
  const chooser = openBudgetChooser();
  expect(screen.queryByLabelText("Monthly budget amount")).not.toBeInTheDocument();

  fireEvent.click(chooser.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(dining).toHaveValue("500"));
  expect(groceries).toHaveValue("950");
  await userEvent.click(screen.getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("dialog", { name: "Budget Settings" })).toBeVisible();
  expect(screen.queryByLabelText("Budget Amount", { exact: true })).not.toBeInTheDocument();
  expect(mocks.forecast).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("dialog", { name: "Budget Settings" })).getByRole("button", { name: "Cancel" }));

  act(() => {
    client.setQueryData(periodProgressKey(2026, 3), [
      { ...progress("dining", "Dining", "500.00"), spent: { amount: "50.00", currency: "ZMW" }, remaining: { amount: "450.00", currency: "ZMW" } },
      progress("groceries", "Groceries", "900.00"),
    ]);
  });
  await waitFor(() => expect(screen.getByRole("button", { name: /^Dining budget category/ })).toHaveAccessibleName(/450\.00 remaining/));
  expect(dining).toHaveValue("500");
  expect(groceries).toHaveValue("950");
});

it("reverts only the rejected category draft and retains the amount in its retryable chooser", async () => {
  mountMarch();
  const groceries = screen.getByLabelText("Budget amount for Groceries");
  fireEvent.change(groceries, { target: { value: "950" } });
  const chooser = openBudgetChooser();
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));
  expect(mocks.forecast).toHaveBeenCalledTimes(1);
  act(() => mocks.forecast.mock.calls[0][1].onError(new Error("Synthetic forecast failure")));

  expect(screen.getByLabelText("Budget amount for Dining")).toHaveValue("500");
  expect(groceries).toHaveValue("950");
  expect(chooser.getByLabelText("Budget Amount")).toHaveValue(525);
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));
  expect(mocks.forecast).toHaveBeenCalledTimes(2);
});

it.each([
  { newer: false, expectedLimit: "500", expectedTotal: "1450.00" },
  { newer: true, expectedLimit: "600", expectedTotal: "1550.00" },
])("retires only the submitted inline draft after saving the original amount (newer edit: $newer)",
  async ({ newer, expectedLimit, expectedTotal }) => {
    mountMarch();
    const dining = screen.getByLabelText("Budget amount for Dining");
    const groceries = screen.getByLabelText("Budget amount for Groceries");
    fireEvent.change(groceries, { target: { value: "950" } });
    fireEvent.change(dining, { target: { value: "600" } });
    fireEvent.keyDown(dining, { key: "Enter" });
    const chooser = within(screen.getByRole("dialog", { name: "Edit Budget" }));
    fireEvent.change(chooser.getByLabelText("Budget Amount"), { target: { value: "500.00" } });
    fireEvent.click(chooser.getByRole("button", { name: "Save" }));
    expect(mocks.forecast).toHaveBeenCalledExactlyOnceWith({
      id: "dining-budget",
      data: {
        year: 2026, month: 3, amount: { amount: "500.00", currency: "ZMW" },
        applyScope: "this_month", months: undefined,
      },
    }, expect.anything());

    if (newer) {
      // A distinct edit can arrive with the very same displayed value.
      fireEvent.change(dining, { target: { value: "601" } });
      fireEvent.change(dining, { target: { value: "600" } });
    }

    const refreshProgress = async (spent: string, remaining: string) => {
      vi.mocked(protectedFetch).mockImplementationOnce(async input => {
        expect(input).toBe("/api/budgets/progress?year=2026&month=3");
        return Response.json({ success: true, data: [
          {
            ...progress("dining", "Dining", "500.00"),
            spent: { amount: spent, currency: "ZMW" }, remaining: { amount: remaining, currency: "ZMW" },
          },
          progress("groceries", "Groceries", "900.00"),
        ] });
      });
      await act(async () => {
        await client.refetchQueries({ queryKey: periodProgressKey(2026, 3), exact: true });
      });
    };
    await refreshProgress("50.00", "450.00");
    const diningRow = () => dining.closest<HTMLElement>('[role="button"]')!;
    await waitFor(() => expect(within(diningRow()).getByTestId("budget-actual")).toHaveTextContent("50.00"));
    expect(dining).toHaveValue("600");

    act(() => mocks.forecast.mock.calls[0][1].onSuccess({ budgetId: "dining-budget" }));
    expect(screen.queryByRole("dialog", { name: "Edit Budget" })).not.toBeInTheDocument();

    await refreshProgress("75.00", "425.00");
    await waitFor(() => expect(within(diningRow()).getByTestId("budget-actual")).toHaveTextContent("75.00"));
    expect(dining).toHaveValue(expectedLimit);
    expect(groceries).toHaveValue("950");
    const expenses = screen.getByRole("progressbar", { name: /^Expenses progress:/ }).parentElement!;
    expect(within(expenses).getByText("ZMW " + expectedTotal + " budget", { exact: true })).toBeVisible();
  },
);

it("allows changing April to March's former amount after the detail period changes", async () => {
  mountMarch();
  fireEvent.click(screen.getByRole("button", { name: /^Dining budget category/ }));
  expect(screen.getByLabelText("Monthly budget amount")).toHaveValue("500");

  await publishHouseholdZone();

  if (!screen.queryByLabelText("Monthly budget amount")) {
    fireEvent.click(screen.getByRole("button", { name: /^Dining budget category/ }));
  }
  const amount = screen.getByLabelText("Monthly budget amount");
  expect(amount).toHaveValue("800");
  fireEvent.change(amount, { target: { value: "500" } });
  fireEvent.blur(amount);

  const chooser = screen.getByRole("dialog", { name: "Edit Budget" });
  expect(chooser).toHaveTextContent("April 2026");
  fireEvent.click(within(chooser).getByRole("button", { name: "Save" }));
  expect(mocks.forecast).toHaveBeenCalledTimes(1);
  expect(mocks.forecast).toHaveBeenCalledWith({
    id: "dining-budget",
    data: {
      year: 2026,
      month: 4,
      amount: { amount: "500.00", currency: "ZMW" },
      applyScope: "this_month",
      months: undefined,
    },
  }, expect.anything());
});

it("does not restore March's inline amount when an empty April edit is cancelled", async () => {
  mountMarch();
  const march = screen.getByLabelText("Budget amount for Dining");
  act(() => { march.focus(); });
  expect(march).toHaveFocus();

  await publishHouseholdZone();

  const april = screen.getByLabelText("Budget amount for Dining");
  if (document.activeElement !== april) act(() => { april.focus(); });
  fireEvent.change(april, { target: { value: "" } });
  fireEvent.blur(april);

  expect(april).toHaveValue("800");
  expect(screen.queryByRole("dialog", { name: "Edit Budget" })).not.toBeInTheDocument();
  expect(mocks.forecast).not.toHaveBeenCalled();
});

it("keeps an explicitly dated March confirmation bound to March after the rollover", async () => {
  mountMarch();
  const march = screen.getByLabelText("Budget amount for Dining");
  fireEvent.change(march, { target: { value: "525" } });
  fireEvent.keyDown(march, { key: "Enter" });
  expect(screen.getByRole("dialog", { name: "Edit Budget" })).toHaveTextContent("March 2026");

  await act(async () => { setHouseholdCalendarTimeZone("Africa/Lusaka"); });
  expect(screen.getByText("April 2026", { selector: "h1" })).toBeInTheDocument();
  const chooser = screen.getByRole("dialog", { name: "Edit Budget" });
  expect(chooser).toHaveTextContent("March 2026");
  fireEvent.click(within(chooser).getByRole("button", { name: "Save" }));

  expect(mocks.forecast).toHaveBeenCalledTimes(1);
  expect(mocks.forecast).toHaveBeenCalledWith({
    id: "dining-budget",
    data: {
      year: 2026,
      month: 3,
      amount: { amount: "525.00", currency: "ZMW" },
      applyScope: "this_month",
      months: undefined,
    },
  }, expect.anything());
});


const aprilProgressPath = "/api/budgets/progress?year=2026&month=4";

function deferUncachedApril() {
  client.removeQueries({ queryKey: periodProgressKey(2026, 4), exact: true });
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>((ready) => { resolve = ready; });
  vi.mocked(protectedFetch).mockImplementation(async (input, init) => {
    if (input !== aprilProgressPath || (init?.method ?? "GET") !== "GET") {
      throw new Error("Unexpected request " + String(input));
    }
    return response;
  });
  return async (data: BudgetWithProgress[]) => {
    await act(async () => { resolve(Response.json({ success: true, data })); });
    await waitFor(() => expect(client.getQueryData(periodProgressKey(2026, 4))).toEqual(data));
  };
}

function openBudgetChooser() {
  const amount = screen.getByLabelText("Budget amount for Dining");
  fireEvent.change(amount, { target: { value: "525" } });
  fireEvent.keyDown(amount, { key: "Enter" });
  const chooser = screen.getByRole("dialog", { name: "Edit Budget" });
  expect(chooser).toHaveTextContent("March 2026");
  return within(chooser);
}

function editAmountForMarch(chooser: Pick<typeof screen, "getByRole" | "getByLabelText">, amount: string) {
  expect(chooser.getByRole("radio", { name: /future months/i })).toBeChecked();
  fireEvent.change(chooser.getByLabelText("Budget Amount"), { target: { value: amount } });
  fireEvent.click(chooser.getByRole("radio", { name: "This month only" }));
  expect(chooser.getByRole("radio", { name: "This month only" })).toBeChecked();
}

async function startLoadingApril() {
  await act(async () => { setHouseholdCalendarTimeZone("Africa/Lusaka"); });
  await waitFor(() => expect(vi.mocked(protectedFetch).mock.calls.some(([input]) => input === aprilProgressPath)).toBe(true));
  expect(client.getQueryState(periodProgressKey(2026, 4))).toMatchObject({ status: "pending", fetchStatus: "fetching" });
  expect(screen.getByText("Loading budgets...")).toBeInTheDocument();
  expect(screen.queryByLabelText("Budget amount for Dining")).not.toBeInTheDocument();
}

function expectForecastWrite(amount: string, currency: string) {
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.forecast).toHaveBeenCalledTimes(1);
  expect(mocks.forecast).toHaveBeenCalledWith({
    id: "dining-budget",
    data: {
      year: 2026,
      month: 3,
      amount: { amount, currency },
      applyScope: "this_month",
      months: undefined,
    },
  }, expect.anything());
}

it("keeps an edited March Budget confirmation mounted through uncached April progress", async () => {
  setCategoryBudgetSettings("all_future");
  const finishApril = deferUncachedApril();
  mountMarch();
  const chooser = openBudgetChooser();
  const originalField = chooser.getByLabelText("Budget Amount");
  editAmountForMarch(chooser, "612.34");

  await startLoadingApril();

  const pendingDialog = screen.getByRole("dialog", { name: "Edit Budget" });
  expect(pendingDialog).toBeInTheDocument();
  const pendingChooser = within(pendingDialog);
  expect(pendingChooser.getByLabelText("Budget Amount")).toBe(originalField);
  expect(originalField).toHaveValue(612.34);
  expect(pendingChooser.getByRole("radio", { name: "This month only" })).toBeChecked();
  await finishApril([progress("groceries", "Groceries", "900.00")]);
  expect(screen.getByText("April 2026", { selector: "h1" })).toBeInTheDocument();
  const loadedDialog = screen.getByRole("dialog", { name: "Edit Budget" });
  expect(loadedDialog).toBeInTheDocument();
  const loadedChooser = within(loadedDialog);
  expect(loadedChooser.getByLabelText("Budget Amount")).toBe(originalField);
  expect(originalField).toHaveValue(612.34);
  expect(loadedChooser.getByRole("radio", { name: "This month only" })).toBeChecked();
  fireEvent.click(loadedChooser.getByRole("button", { name: "Save" }));

  expectForecastWrite("612.34", "ZMW");
});

it("keeps the March Forecast amount, denomination, and chosen scope through uncached April", async () => {
  setCategoryBudgetSettings("all_future");
  mocks.forecastData = {
    range: [{ year: 2026, month: 3 }],
    budgets: [{
      ...progress("dining", "Dining", "500.00"),
      periods: [{ year: 2026, month: 3, amount: { amount: "183.33", currency: "USD" } }],
    }],
  };
  const finishApril = deferUncachedApril();
  mountMarch();
  fireEvent.click(screen.getByRole("button", { name: "Forecast" }));
  fireEvent.click(screen.getByRole("button", { name: "USD 183.33" }));
  expect(screen.getByRole("heading", { name: "Edit Forecast" })).toBeInTheDocument();
  expect(screen.getByLabelText("Currency")).toHaveValue("USD");
  const originalField = screen.getByLabelText("Budget Amount");
  editAmountForMarch(screen, "209.17");

  await startLoadingApril();

  expect(screen.queryByText("Budget Item")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Budget Amount")).toBe(originalField);
  expect(originalField).toHaveValue(209.17);
  expect(screen.getByRole("radio", { name: "This month only" })).toBeChecked();
  await finishApril([progress("groceries", "Groceries", "900.00")]);
  expect(screen.getByLabelText("Currency")).toHaveValue("USD");
  expect(screen.getByLabelText("Budget Amount")).toHaveValue(209.17);
  expect(screen.getByRole("radio", { name: "This month only" })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  expectForecastWrite("209.17", "USD");
});

it("saves a March-only budget without taking its currency from unavailable April progress", async () => {
  client.setQueryData(periodProgressKey(2026, 4), [progress("groceries", "Groceries", "900.00")]);
  client.setQueryData(periodUnavailableKey(2026, 4), [{
    id: "dining-budget", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
    reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "April's limit is denominated in USD." },
  }]);
  mountMarch();
  const chooser = openBudgetChooser();

  await act(async () => {
    client.setQueryData(periodUnavailableKey(2026, 3), [{
      id: "other-dining-budget", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
      reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "A different March budget is denominated in USD." },
    }]);
    setHouseholdCalendarTimeZone("Africa/Lusaka");
  });
  expect(screen.getByText("April 2026", { selector: "h1" })).toBeInTheDocument();
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));

  expectForecastWrite("525.00", "ZMW");
});

it("writes nothing for all future months when a same-category budget became unavailable before Save", async () => {
  mountMarch();
  const chooser = openBudgetChooser();
  await act(async () => {
    client.setQueryData(periodUnavailableKey(2026, 3), [{
      id: "other-dining-budget", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
      reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "A different March budget is denominated in USD." },
    }]);
  });
  fireEvent.click(chooser.getByRole("radio", { name: "This and all future months" }));
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));

  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.forecast).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Edit Budget" })).toBeInTheDocument();
});

it.each(["available", "withheld", "pending"] as const)(
  "refuses a March create when April's same-category progress is %s",
  async (state) => {
    const groceries = progress("groceries", "Groceries", "900.00");
    client.setQueryData(periodProgressKey(2026, 3), [groceries]);
    client.setQueryData(periodProgressKey(2026, 4), state === "available"
      ? [progress("dining", "Dining", "800.00"), groceries]
      : [groceries]);
    if (state === "withheld") {
      client.setQueryData(periodUnavailableKey(2026, 4), [{
        id: "withheld-april-dining", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
        reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "April's limit is denominated in USD." },
      }]);
    }
    const finishApril = state === "pending" ? deferUncachedApril() : undefined;
    render(budgetTree());
    fireEvent.click(await screen.findByRole("button", { name: "Show 1 unbudgeted" }));
    openBudgetChooser();

    if (state === "pending") await startLoadingApril();
    else {
      await act(async () => { setHouseholdCalendarTimeZone("Africa/Lusaka"); });
      expect(screen.getByText("April 2026", { selector: "h1" })).toBeInTheDocument();
    }
    const chooser = within(screen.getByRole("dialog", { name: "Edit Budget" }));
    fireEvent.click(chooser.getByRole("button", { name: "Save" }));

    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.forecast).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringMatching(/reopen/i) }));
    await finishApril?.([groceries]);
  },
);

it("retires a pending follow-up when the authority that opened March's confirmation changes", () => {
  setCategoryBudgetSettings("all_future");
  const view = mountMarch();
  const chooser = openBudgetChooser();
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));
  expect(mocks.update).toHaveBeenCalledTimes(1);
  const afterFirstWrite = mocks.update.mock.calls[0][1].onSuccess;

  operation = createOperationLifetime({ subject: "other-member", household: "household" });
  activateOperationLifetime(operation);
  view.rerender(budgetTree());

  act(() => { afterFirstWrite(); });
  expect(mocks.forecast).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog", { name: "Edit Budget" })).not.toBeInTheDocument();
});


it("blocks a March create if the March cache becomes withheld after opening the chooser", async () => {
  const groceries = progress("groceries", "Groceries", "900.00");
  client.setQueryData(periodProgressKey(2026, 3), [groceries]);
  render(budgetTree());
  fireEvent.click(await screen.findByRole("button", { name: "Show 1 unbudgeted" }));
  const chooser = openBudgetChooser();

  await act(async () => {
    client.setQueryData(periodUnavailableKey(2026, 3), [{
      id: "withheld-march-dining", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
      reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "March's limit is denominated in USD." },
    }]);
  });
  expect(screen.getByText("March 2026", { selector: "h1" })).toBeInTheDocument();
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));

  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.forecast).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "March's limit is denominated in USD." }));
});


it.each(["this_month", "all_future"] as const)(
  "refuses a March %s update after the original budget ID becomes withheld",
  async (scope) => {
    setCategoryBudgetSettings(scope);
    mountMarch();
    openBudgetChooser();

    await act(async () => {
      client.setQueryData(periodUnavailableKey(2026, 3), [{
        id: "dining-budget", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
        reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "The March Dining budget is unavailable in ZMW." },
      }]);
      client.setQueryData(periodProgressKey(2026, 3), [progress("groceries", "Groceries", "900.00")]);
      setHouseholdCalendarTimeZone("Africa/Lusaka");
    });
    expect(screen.getByText("April 2026", { selector: "h1" })).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Edit Budget" });
    expect(dialog).toHaveTextContent("March 2026");
    const chooser = within(dialog);
    expect(chooser.getByRole("radio", { name: scope === "this_month" ? "This month only" : /future months/i })).toBeChecked();
    fireEvent.click(chooser.getByRole("button", { name: "Save" }));

    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.forecast).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
      description: "The March Dining budget is unavailable in ZMW.",
    }));
  },
);

it.each(["USD", undefined])(
  "refuses a ZMW create when live household currency becomes %s and accepts a fresh USD confirmation",
  async (liveCurrency) => {
    client.setQueryData(periodProgressKey(2026, 3), [progress("groceries", "Groceries", "900.00")]);
    const view = render(budgetTree());
    fireEvent.click(await screen.findByRole("button", { name: "Show 1 unbudgeted" }));
    openBudgetChooser();

    mocks.householdCurrency = liveCurrency;
    view.rerender(budgetTree());
    const chooser = within(screen.getByRole("dialog", { name: "Edit Budget" }));
    fireEvent.click(chooser.getByRole("button", { name: "Save" }));

    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.forecast).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringMatching(/reopen/i) }));

    fireEvent.click(chooser.getByRole("button", { name: "Cancel" }));
    mocks.householdCurrency = "USD";
    view.rerender(budgetTree());
    const reopened = openBudgetChooser();
    fireEvent.click(reopened.getByRole("button", { name: "Save" }));

    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith({
      name: "Dining",
      categoryId: "dining",
      period: "monthly",
      amount: { amount: "525.00", currency: "USD" },
      onlyFor: { year: 2026, month: 3 },
    }, expect.anything());
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.forecast).not.toHaveBeenCalled();
  },
);

it("stops the delayed all-future follow-up when March withholds the newly created budget ID", async () => {
  setCategoryBudgetSettings("all_future");
  client.setQueryData(periodProgressKey(2026, 3), [progress("groceries", "Groceries", "900.00")]);
  render(budgetTree());
  fireEvent.click(await screen.findByRole("button", { name: "Show 1 unbudgeted" }));
  const chooser = openBudgetChooser();
  expect(chooser.getByRole("radio", { name: /future months/i })).toBeChecked();
  fireEvent.click(chooser.getByRole("button", { name: "Save" }));

  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.create).toHaveBeenCalledWith({
    name: "Dining",
    categoryId: "dining",
    period: "monthly",
    amount: { amount: "525.00", currency: "ZMW" },
    deferSuccess: true,
  }, expect.anything());
  expect(mocks.forecast).not.toHaveBeenCalled();
  const afterCreate = mocks.create.mock.calls[0][1].onSuccess;

  await act(async () => {
    client.setQueryData(periodUnavailableKey(2026, 3), [{
      id: "created-dining-budget", name: "Dining", categoryId: "dining", categoryGroupId: null, currency: "USD",
      reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "The new March Dining budget is unavailable in ZMW." },
    }]);
  });
  act(() => { afterCreate({ id: "created-dining-budget" }); });

  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.forecast).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: "Budget partially saved",
    description: expect.stringContaining("The new March Dining budget is unavailable in ZMW."),
  }));
});
