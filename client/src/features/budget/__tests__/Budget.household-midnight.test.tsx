import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { budgetKeys, type BudgetWithProgress } from "@/hooks/useBudgets";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import Budget from "@/pages/Budget";

const mutations = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), forecast: vi.fn(), move: vi.fn(), toast: vi.fn() }));
vi.mock("@/hooks/useBudgets", async original => ({
  ...await original<typeof import("@/hooks/useBudgets")>(),
  useCreateBudget: () => ({ mutate: mutations.create, isPending: false }),
  useUpdateBudget: () => ({ mutate: mutations.update, isPending: false }),
  useUpdateBudgetForecast: () => ({ mutate: mutations.forecast, isPending: false }),
  useMoveBudgetAmount: () => ({ mutate: mutations.move, isPending: false }),
}));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mutations.toast }) }));

const fixtures = vi.hoisted(() => ({
  mode: "category",
  applyScope: "this_month",
  categories: {
    groups: [
      { id: "food", name: "Food", type: "expense", budgetMode: "by_category" },
      { id: "housing", name: "Housing", type: "expense", budgetMode: "by_group" },
    ],
    categories: [{ id: "dining", groupId: "food", name: "Dining", includeInBudget: true }],
  },
}));

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn<typeof protectedFetch>() }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ lifetime: null, status: null }) }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ currency: "ZMW", formatCurrency: (amount: number) => "ZMW " + amount.toFixed(2) }),
}));
vi.mock("@/hooks/use-settings", () => ({
  useHousehold: () => ({ data: { household: { id: "household", currency: "ZMW" } } }),
  useCategories: () => ({ data: fixtures.categories, isLoading: false }),
}));
vi.mock("@/hooks/useGoals", () => ({ useGoals: () => ({ data: undefined }) }));

const money = (value: string) => ({ amount: value, currency: "ZMW" });
const progressPath = "/api/budgets/progress";
const pinnedPath = progressPath + "?year=2026&month=9";
const instant = new Date("2026-11-11T21:59:59.500Z");
let client: QueryClient;
let operation: ReturnType<typeof createOperationLifetime>;
let readProgress: (url: URL) => Response | Promise<Response>;

function progress(id: string, target: Partial<BudgetWithProgress>, spent: string, remaining: string): BudgetWithProgress {
  return {
    id, householdId: "household", name: id, amount: money("500.00"),
    spent: money(spent), remaining: money(remaining), percentUsed: 30,
    period: "monthly", rolloverEnabled: false, isActive: true,
    createdAt: "2026-01-01", updatedAt: "2026-01-01",
    ...target,
  };
}

function response(spent = "200.00", remaining = "300.00", withheldName = "Previous notice") {
  return Response.json({
    success: true,
    data: [
      progress("dining-budget", { categoryId: "dining" }, spent, remaining),
      progress("housing-budget", { categoryGroupId: "housing" }, "10.00", "490.00"),
      progress("flex-budget", { isFlexBucket: true }, "10.00", "490.00"),
    ],
    meta: {
      unavailableBudgets: [{
        id: "withheld", name: withheldName, categoryId: "other", categoryGroupId: null, currency: "USD",
        reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "Currency mismatch" },
      }],
      unbudgetedSpent: { expense: withheldName === "Current notice" ? null : money("25.00") },
    },
  });
}

function holdResponse() {
  let release!: (value: Response) => void;
  const promise = new Promise<Response>(resolve => { release = resolve; });
  return { promise, release };
}

function mountBudget() {
  render(<QueryClientProvider client={client}><Budget /></QueryClientProvider>);
}

function reads(path: string) {
  return vi.mocked(protectedFetch).mock.calls.filter(([input]) => input === path).length;
}

async function rendered(assertion: () => void) {
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  assertion();
}

async function showPeriod(name: string) {
  await rendered(() => expect(screen.getByRole("heading", { name })).toBeVisible());
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(instant);
  fixtures.mode = "category";
  fixtures.applyScope = "this_month";
  for (const mutation of Object.values(mutations)) mutation.mockReset();
  setCalendarTimeZone("UTC");
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  operation = createOperationLifetime({ household: "household", subject: "member" });
  activateOperationLifetime(operation);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  readProgress = () => response();
  vi.mocked(protectedFetch).mockReset().mockImplementation(async input => {
    const url = new URL(String(input), "https://budget.test");
    if (url.pathname === progressPath) return readProgress(url);
    if (url.pathname === "/api/budgets/settings") {
      return Response.json({ success: true, data: { budgetSystem: fixtures.mode, defaultApplyScope: fixtures.applyScope } });
    }
    if (url.pathname === "/api/budgets/forecast") {
      return Response.json({ success: true, data: { range: [], budgets: [] } });
    }
    throw new Error("Unexpected budget request " + url.pathname);
  });
});

afterEach(() => {
  cleanup();
  client.clear();
  retireOperationLifetime(operation);
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  vi.useRealTimers();
});

it("refreshes a pinned month at Lusaka midnight and isolates a late previous-day response", async () => {
  vi.setSystemTime(new Date("2026-11-11T21:59:50Z"));
  const oldRequest = holdResponse();
  const newRequest = holdResponse();
  let septemberReads = 0;
  readProgress = url => {
    if (url.searchParams.get("month") !== "9") return response();
    septemberReads++;
    if (septemberReads === 2) return oldRequest.promise;
    if (septemberReads === 3) return newRequest.promise;
    return response();
  };
  mountBudget();
  await showPeriod("November 2026");
  fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
  await showPeriod("October 2026");
  fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
  await showPeriod("September 2026");
  expect(screen.getByRole("button", { name: /^Dining budget category, .*200[.]00 spent, .*300[.]00 remaining/ })).toBeVisible();

  let oldRead!: Promise<void>;
  act(() => { oldRead = client.refetchQueries({ queryKey: budgetKeys.progress(2026, 9) }); });
  expect(reads(pinnedPath)).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(reads(pinnedPath)).toBe(3);
  expect(screen.getByText("Loading budgets...")).toBeVisible();
  expect(screen.queryByText("Previous notice")).not.toBeInTheDocument();

  await act(async () => { newRequest.release(response("150.00", "350.00", "Current notice")); });
  await showPeriod("September 2026");
  expect(screen.getByRole("button", { name: /^Dining budget category, .*150[.]00 spent, .*350[.]00 remaining/ })).toBeVisible();
  expect(screen.getByText("Current notice")).toBeVisible();
  expect(screen.getAllByLabelText(/expenses total is incomplete/i).length).toBeGreaterThan(0);

  await act(async () => {
    oldRequest.release(response("199.00", "301.00", "Late notice"));
    await oldRead;
  });
  expect(screen.queryByText("Late notice")).not.toBeInTheDocument();
  expect(screen.getByText("Current notice")).toBeVisible();
  expect(screen.getByRole("button", { name: /^Dining budget category, .*150[.]00 spent/ })).toBeVisible();
});

it.each([
  { mode: "category", zone: null, event: "focus", inputs: ["Budget amount for Dining", "Budget amount for Housing group"] },
  { mode: "flex", zone: "Africa/Lusaka", event: "visibilitychange", inputs: ["Budget amount for Flexible group"] },
])("recovers on $event and retains eligible $mode drafts", async ({ mode, zone, event, inputs }) => {
  fixtures.mode = mode;
  setHouseholdCalendarTimeZone(zone);
  setCalendarTimeZone("America/Los_Angeles");
  const before = zone ? instant : new Date("2026-11-11T23:59:59.500Z");
  vi.setSystemTime(before);
  const next = holdResponse();
  let refreshed = false;
  readProgress = () => refreshed ? next.promise : response();
  mountBudget();
  await showPeriod("November 2026");
  await rendered(() => {
    for (const label of inputs) expect(screen.getByLabelText(label)).toHaveValue("500");
  });
  for (const label of inputs) fireEvent.change(screen.getByLabelText(label), { target: { value: "525" } });

  // Jump the wall clock without running the scheduled timer.
  refreshed = true;
  vi.setSystemTime(new Date(+before + 1_000));
  await act(async () => {
    if (event === "focus") window.dispatchEvent(new Event("focus"));
    else {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      try { document.dispatchEvent(new Event("visibilitychange")); } finally { visibility.mockRestore(); }
    }
  });
  expect(reads(progressPath + "?year=2026&month=11")).toBe(2);
  expect(screen.getByText("Loading budgets...")).toBeVisible();

  await act(async () => { next.release(response("150.00", "350.00", "Current notice")); });
  await showPeriod("November 2026");
  for (const label of inputs) expect(screen.getByLabelText(label)).toHaveValue("525");
  expect(vi.mocked(protectedFetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});

it("keeps a dated confirmation open and refuses its pre-midnight target while progress is unverified", async () => {
  const current = holdResponse();
  mountBudget();
  await showPeriod("November 2026");
  const amount = screen.getByLabelText("Budget amount for Dining");
  fireEvent.change(amount, { target: { value: "550" } });
  fireEvent.keyDown(amount, { key: "Enter" });
  const dialog = () => screen.getByRole("dialog", { name: "Edit Budget" });
  const save = () => fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(dialog()).toHaveTextContent("November 2026");

  readProgress = () => current.promise;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(screen.getByText("Loading budgets...")).toBeInTheDocument();
  save();
  expect(mutations.forecast).not.toHaveBeenCalled();
  expect(mutations.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: "Budget not saved", description: expect.stringMatching(/progress.*retry|progress.*try again/i),
  }));

  const replacement = progress("replacement-dining", { categoryId: "dining" }, "150.00", "350.00");
  await act(async () => { current.release(Response.json({ success: true, data: [replacement] })); });
  await rendered(() => expect(reads(progressPath + "?year=2026&month=11")).toBe(2));
  expect(screen.queryByText("Loading budgets...")).not.toBeInTheDocument();
  save();
  expect(mutations.forecast).not.toHaveBeenCalled();
  expect(dialog()).toHaveTextContent("November 2026");
});

it.each([
  { firstWrite: "create", freshTarget: "same" },
  { firstWrite: "update", freshTarget: "same" },
  { firstWrite: "create", freshTarget: "withheld" },
  { firstWrite: "update", freshTarget: "replaced" },
  { firstWrite: "update", freshTarget: "different currency" },
] as const)("$firstWrite completing across midnight handles a $freshTarget target exactly once", async ({ firstWrite, freshTarget }) => {
  fixtures.applyScope = "all_future";
  const saved = progress("dining-budget", { categoryId: "dining", amount: money("550.00") }, "150.00", "400.00");
  const newDay = holdResponse();
  let nextDay = false;
  readProgress = () => nextDay ? newDay.promise : firstWrite === "create"
    ? Response.json({ success: true, data: [] })
    : response();

  mountBudget();
  await showPeriod("November 2026");
  if (firstWrite === "create") fireEvent.click(screen.getByRole("button", { name: "Show 1 unbudgeted" }));
  const amount = screen.getByLabelText("Budget amount for Dining");
  fireEvent.change(amount, { target: { value: "550" } });
  fireEvent.keyDown(amount, { key: "Enter" });

  const saveButton = within(screen.getByRole("dialog", { name: "Edit Budget" })).getByRole("button", { name: "Save" });
  fireEvent.click(saveButton);
  fireEvent.click(saveButton);
  const initial = mutations[firstWrite];
  expect(initial).toHaveBeenCalledTimes(1);
  expect(initial.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ deferSuccess: true }));
  const completeFirstWrite: (row: BudgetWithProgress) => void = initial.mock.calls[0]?.[1]?.onSuccess;
  expect(mutations.forecast).not.toHaveBeenCalled();

  nextDay = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(screen.getByText("Loading budgets...")).toBeInTheDocument();
  const rows = freshTarget === "withheld" ? [] : [
    freshTarget === "replaced" ? { ...saved, id: "replacement" }
      : freshTarget === "different currency" ? { ...saved, amount: { amount: "550.00", currency: "USD" } }
      : saved,
  ];
  const unavailableBudgets = freshTarget === "withheld" ? [{
    id: saved.id, categoryId: saved.categoryId, categoryGroupId: null, name: "Dining", currency: "USD",
    reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "Dining is withheld in the refreshed period." },
  }] : [];
  await act(async () => { newDay.release(Response.json({ success: true, data: rows, meta: { unavailableBudgets } })); });
  await rendered(() => expect(screen.getByText("November 2026", { selector: "h1" })).toBeInTheDocument());

  act(() => {
    completeFirstWrite(saved);
    completeFirstWrite(saved);
  });
  expect(initial).toHaveBeenCalledTimes(1);
  if (freshTarget === "same") {
    expect(mutations.forecast).toHaveBeenCalledExactlyOnceWith({
      id: saved.id,
      data: { year: 2026, month: 11, amount: money("550.00"), applyScope: "all_future", months: 12 },
      reportPartialFailure: true,
    }, expect.anything());
    act(() => { mutations.forecast.mock.calls[0][1].onSuccess(); });
    expect(screen.queryByRole("dialog", { name: "Edit Budget" })).not.toBeInTheDocument();
    expect(mutations.toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Budget partially saved" }));
  } else {
    expect(mutations.forecast).not.toHaveBeenCalled();
    expect(mutations.toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Budget partially saved",
      description: expect.stringMatching(/recurring budget was saved.*forecast.*reopen/i),
    }));
    expect(screen.queryByRole("dialog", { name: "Edit Budget" })).not.toBeInTheDocument();
  }
});

it("keeps unsaved Budget Settings through same-month progress loading and recovery", async () => {
  const nextDay = holdResponse();
  mountBudget();
  await showPeriod("November 2026");
  fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
  const scope = () => within(screen.getByRole("dialog", { name: "Budget Settings" }))
    .getByRole("radio", { name: /All future months/ });
  fireEvent.click(scope());
  expect(scope()).toBeChecked();

  readProgress = () => nextDay.promise;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(screen.getByText("Loading budgets...")).toBeInTheDocument();
  expect(scope()).toBeChecked();

  await act(async () => { nextDay.release(response()); });
  await rendered(() => expect(screen.queryByText("Loading budgets...")).not.toBeInTheDocument());
  expect(scope()).toBeChecked();
});

it("keeps Move Money input while same-month progress is loading and uses refreshed targets", async () => {
  vi.setSystemTime(new Date("2026-11-11T21:59:30Z"));
  const nextDay = holdResponse();
  mountBudget();
  await showPeriod("November 2026");
  fireEvent.click(screen.getByRole("button", { name: /^Move money for Dining/ }));
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.click(screen.getByLabelText("To", { selector: "button" }));
  await user.click(screen.getByRole("option", { name: "housing-budget" }));
  fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "27.50" } });
  const move = () => screen.getByRole("button", { name: "Move", exact: true });
  expect(move()).toBeEnabled();

  readProgress = () => nextDay.promise;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(screen.getByText("Loading budgets...")).toBeInTheDocument();
  expect(screen.getByLabelText("Amount")).toHaveValue("27.50");
  expect(screen.getByText(/progress.*try again/i)).toBeVisible();
  expect(move()).toBeDisabled();
  fireEvent.click(move());
  expect(mutations.move).not.toHaveBeenCalled();

  await act(async () => { nextDay.release(response()); });
  await rendered(() => expect(move()).toBeEnabled());
  expect(screen.getByLabelText("Amount")).toHaveValue("27.50");
  fireEvent.click(move());
  expect(mutations.move).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    fromBudgetId: "dining-budget", toBudgetId: "housing-budget",
    year: 2026, month: 11, amount: money("27.5"),
  }), expect.anything());
});

it("reopens category history with the same household day as the refreshed Budget row", async () => {
  let nextDay = false;
  readProgress = url => !nextDay ? response()
    : url.searchParams.get("month") === "10" ? response("120.00", "380.00") : response("150.00", "350.00");
  const openDining = () => fireEvent.click(screen.getByRole("button", { name: /^Dining budget category/ }));
  const octoberPath = progressPath + "?year=2026&month=10";

  mountBudget();
  await showPeriod("November 2026");
  openDining();
  await rendered(() => expect(screen.getByText(/Last month:/)).toHaveTextContent(/200[.]00/));
  expect(reads(octoberPath)).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));

  nextDay = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  await showPeriod("November 2026");
  expect(screen.getByRole("button", { name: /^Dining budget category, .*150[.]00 spent/ })).toBeVisible();
  openDining();
  await rendered(() => expect(screen.getByText(/Last month:/)).toHaveTextContent(/120[.]00/));
  expect(reads(octoberPath)).toBe(2);
});
