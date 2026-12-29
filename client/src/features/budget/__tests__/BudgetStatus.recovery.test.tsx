/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BudgetStatusWidget from "@/components/dashboard/BudgetStatusWidget";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { budgetKeys, type BudgetSettings, type BudgetWithProgress } from "@/hooks/useBudgets";
import type { UnavailableBudget } from "@/hooks/useUnavailableBudgets";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";

const identity = { subject: "budget-status-reader", household: "budget-status-household" };
const progressPath = "/api/budgets/progress?year=2026&month=10";
const settingsPath = "/api/budgets/settings";
const progressKey = budgetKeys.progress(2026, 10, "Africa/Lusaka:2026-10-01");
const settingsKey = budgetKeys.settings();
const privateDiagnostic = "Private budget status fixture diagnostic";
const date = "2026-10-01T00:00:00Z";
const money = (amount: string) => ({ amount, currency: "ZMW" });
type Mode = BudgetSettings["budgetSystem"];

const category: BudgetWithProgress = {
  id: "groceries-budget", householdId: identity.household, name: "Groceries", currency: "ZMW",
  categoryId: "groceries-category", categoryGroupId: null, isFlexBucket: false,
  period: "monthly", rolloverEnabled: false, isActive: true, createdAt: date, updatedAt: date,
  amount: money("600.00"), spent: money("195.00"), remaining: money("405.00"), percentUsed: 32.5,
};
const flex: BudgetWithProgress = {
  ...category, id: "flex-budget", name: "Flex Budget", categoryId: null, isFlexBucket: true,
  amount: money("400.00"), spent: money("117.50"), remaining: money("282.50"), percentUsed: 29.38,
};
const updatedCategory: BudgetWithProgress = {
  ...category, amount: money("855.00"), spent: money("72.25"), remaining: money("782.75"), percentUsed: 8.45,
};
const unavailableFlex: UnavailableBudget = {
  id: flex.id, name: flex.name, categoryId: null, categoryGroupId: null, currency: "USD",
  reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "Budget currency USD does not match the household currency" },
};

function progressResponse(data: BudgetWithProgress[], unavailableBudgets: UnavailableBudget[] = []) {
  return Response.json({ success: true, data, meta: { unavailableBudgets } });
}

function settingsResponse(budgetSystem: Mode) {
  return Response.json({ success: true, data: { budgetSystem, defaultApplyScope: "this_month" } });
}

function refused(status: 403 | 503) {
  return Response.json({ success: false, error: {
    code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: privateDiagnostic,
  } }, { status });
}

let client: QueryClient | undefined;
let wasOnline: boolean;
let documentClass: string;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  activateOperationLifetime(createOperationLifetime(identity));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-30T22:30:00Z"));
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  documentClass = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(wasOnline);
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = documentClass;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const get = (path: string) => ({ method: "GET", path, credentials: "include", ...identity });
type Read = ReturnType<typeof get>;

function setup(rows = [flex, category], mode: Mode = "flex", unavailable: UnavailableBudget[] = []) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const progress = vi.fn(async (_request: Read) => progressResponse(rows, unavailable));
  const settings = vi.fn(async (_request: Read) => settingsResponse(mode));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const read = { method, path: url.pathname + url.search, credentials: init?.credentials ?? "",
      subject: headers.get("x-capital-subject") ?? "", household: headers.get("x-capital-household") ?? "" };
    if (method === "GET" && url.pathname === "/api/budgets/progress") return progress(read);
    if (method === "GET" && url.pathname === settingsPath) return settings(read);
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: { settings: {
        userId: identity.subject, theme: "light", currency: "USD", numberFormat: "US", timezone: "Africa/Lusaka",
      } } });
    }
    throw new Error(`Unexpected budget status fixture request ${method} ${url.pathname}`);
  });
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><BudgetStatusWidget /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { queryClient, show, progress, settings, user: userEvent.setup() };
}

const figures = /^(?:K|\$)(?:0\.00|117\.50|195\.00|400\.00|600\.00|72\.25|855\.00|312\.50|1,000\.00)$/;
const empty = /No budgets to show/i;

function expectNoFigures() {
  expect(screen.queryAllByText(figures)).toHaveLength(0);
  expect(screen.queryByText(/You've spent/i)).not.toBeInTheDocument();
  expect(screen.queryByText("You are on track.")).not.toBeInTheDocument();
}

function expectUnresolved() {
  expectNoFigures();
  expect(screen.queryByText(empty)).not.toBeInTheDocument();
}

async function expectMode(mode: Mode) {
  const [spent, limit, hidden] = mode === "flex" ? ["K117.50", "K400.00", "K195.00"] : ["K195.00", "K600.00", "K117.50"];
  expect(await screen.findByText(spent)).toBeVisible();
  expect(screen.getByText(limit)).toBeVisible();
  expect(screen.queryByText(hidden)).not.toBeInTheDocument();
  expect(screen.queryByText("K312.50")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
}

async function retryButton() {
  const error = await screen.findByRole("alert");
  expect(error).toHaveTextContent("Unable to load budget status");
  expect(screen.queryByText(new RegExp(privateDiagnostic))).not.toBeInTheDocument();
  expectUnresolved();
  return within(error).getByRole("button", { name: "Try again" });
}

it.each([
  { scope: "a reported flex row", rows: [flex, category], unavailable: [], recover: "flex" },
  { scope: "an unavailable flex row", rows: [category], unavailable: [unavailableFlex], recover: "category" },
] as const)("retries the first settings refusal for $scope without another progress request", async scenario => {
  const { show, queryClient, progress, settings, user } = setup([...scenario.rows], scenario.recover, [...scenario.unavailable]);
  const initial = Promise.withResolvers<Response>();
  settings.mockReturnValueOnce(initial.promise);
  show();
  await waitFor(() => expect(settings.mock.calls).toEqual([[get(settingsPath)]]));
  expect(screen.getByRole("status")).toHaveTextContent("Loading budget status…");
  expectUnresolved();
  await act(async () => initial.resolve(refused(503)));

  const recovery = Promise.withResolvers<Response>();
  settings.mockReturnValueOnce(recovery.promise);
  await user.click(await retryButton());
  await waitFor(() => expect(settings.mock.calls).toEqual([[get(settingsPath)], [get(settingsPath)]]));
  expect(queryClient.getQueryState(settingsKey)?.fetchStatus).toBe("fetching");
  expectUnresolved();
  await act(async () => recovery.resolve(settingsResponse(scenario.recover)));
  await expectMode(scenario.recover);
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
});

it("withdraws a cached flex mode after settings refusal and waits for Retry to confirm category mode", async () => {
  const { show, queryClient, progress, settings, user } = setup();
  show();
  await expectMode("flex");
  expect(queryClient.getQueryData(settingsKey)).toMatchObject({ budgetSystem: "flex" });

  settings.mockResolvedValueOnce(refused(403));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: settingsKey, exact: true }); });
  const retry = await retryButton();
  const recovery = Promise.withResolvers<Response>();
  settings.mockReturnValueOnce(recovery.promise);
  await user.click(retry);
  await waitFor(() => expect(settings.mock.calls).toEqual(Array.from({ length: 3 }, () => [get(settingsPath)])));
  expect(queryClient.getQueryState(settingsKey)?.fetchStatus).toBe("fetching");
  expectUnresolved();
  await act(async () => recovery.resolve(settingsResponse("category")));
  await expectMode("category");
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
});

it("retries refused progress first when both mounted reads failed with cached data", async () => {
  const { show, queryClient, progress, settings, user } = setup();
  show();
  await expectMode("flex");
  expect(queryClient.getQueryData(progressKey)).toEqual([flex, category]);

  settings.mockResolvedValueOnce(refused(503));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: settingsKey, exact: true }); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load budget status");
  progress.mockResolvedValueOnce(refused(403));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: progressKey, exact: true }); });

  const recovery = Promise.withResolvers<Response>();
  progress.mockReturnValueOnce(recovery.promise);
  await user.click(await retryButton());
  await waitFor(() => expect(progress.mock.calls).toEqual(Array.from({ length: 3 }, () => [get(progressPath)])));
  expect(settings.mock.calls).toEqual([[get(settingsPath)], [get(settingsPath)]]);
  expectUnresolved();

  await act(async () => recovery.resolve(progressResponse([updatedCategory])));
  expect(await screen.findByText("K72.25")).toBeVisible();
  expect(screen.getByText("K855.00")).toBeVisible();
  expect(screen.queryByText("K117.50")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(settings.mock.calls).toHaveLength(2);
});

it.each([
  { problem: "a null row", rows: [null] },
  { problem: "a null row after a flex row", rows: [flex, null] },
])("withholds cached progress for $problem and retries progress without loading settings", async ({ rows }) => {
  const { show, queryClient, progress, settings, user } = setup([category]);
  show();
  await expectMode("category");
  expect(settings).not.toHaveBeenCalled();

  progress.mockResolvedValueOnce(Response.json({ success: true, data: rows, meta: { unavailableBudgets: [] } }));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: progressKey, exact: true }); });
  const retry = await retryButton();
  expect(progress.mock.calls).toEqual([[get(progressPath)], [get(progressPath)]]);
  expect(settings).not.toHaveBeenCalled();

  const recovery = Promise.withResolvers<Response>();
  progress.mockReturnValueOnce(recovery.promise);
  await user.click(retry);
  await waitFor(() => expect(progress.mock.calls).toEqual([[get(progressPath)], [get(progressPath)], [get(progressPath)]]));
  expectUnresolved();
  expect(settings).not.toHaveBeenCalled();

  await act(async () => recovery.resolve(progressResponse([updatedCategory])));
  expect(await screen.findByText("K72.25")).toBeVisible();
  expect(screen.getByText("K855.00")).toBeVisible();
  expect(screen.queryByText("K195.00")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(settings).not.toHaveBeenCalled();
});

it.each([
  { scenario: "no rows", rows: [], settingsReads: 0 },
  { scenario: "only an unselected flex row", rows: [flex], settingsReads: 1 },
])("shows a confirmed empty view with $scenario", async ({ rows, settingsReads }) => {
  const { show, settings, progress } = setup(rows, "category");
  show();
  expect(await screen.findByText(empty)).toBeVisible();
  expect(screen.getByRole("link", { name: "View budgets" })).toHaveAttribute("href", "/budget");
  expectNoFigures();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(settings).toHaveBeenCalledTimes(settingsReads);
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
});

it("shows category progress without loading settings when there is no flex scope", async () => {
  const { show, progress, settings } = setup([category]);
  show();
  await expectMode("category");
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
  expect(settings).not.toHaveBeenCalled();
});

it("keeps a withheld flex scope unavailable when flex mode is confirmed", async () => {
  const { show, settings } = setup([category], "flex", [unavailableFlex]);
  show();
  expect(await screen.findByRole("alert")).toHaveTextContent("Budget status unavailable");
  expectUnresolved();
  expect(settings.mock.calls).toEqual([[get(settingsPath)]]);
});

it("shows no budget figures while the first progress read is paused and recovers on reconnect", async () => {
  const { show, queryClient, progress, settings } = setup();
  onlineManager.setOnline(false);
  show();
  await waitFor(() => expect(queryClient.getQueryState(progressKey)?.fetchStatus).toBe("paused"));
  expect(screen.getByRole("status")).toHaveTextContent("Loading budget status…");
  expectUnresolved();
  expect(progress).not.toHaveBeenCalled();
  expect(settings).not.toHaveBeenCalled();

  act(() => { onlineManager.setOnline(true); });
  await expectMode("flex");
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
  expect(settings.mock.calls).toEqual([[get(settingsPath)]]);
});
