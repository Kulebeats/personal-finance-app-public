/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BudgetStatusWidget from "@/components/dashboard/BudgetStatusWidget";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { budgetKeys, type BudgetSettings, type BudgetWithProgress } from "@/hooks/useBudgets";
import { unavailableBudgetsKey, type UnavailableBudget } from "@/hooks/useUnavailableBudgets";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";

const identity = { subject: "budget-direction-reader", household: "budget-direction-household" };
const progressPath = "/api/budgets/progress?year=2026&month=10";
const settingsPath = "/api/budgets/settings";
const recognitionDay = "Africa/Lusaka:2026-10-01";
const progressKey = budgetKeys.progress(2026, 10, recognitionDay);
const withheldKey = unavailableBudgetsKey(2026, 10, recognitionDay);
const date = "2026-10-01T00:00:00Z";
const money = (amount: string) => ({ amount, currency: "ZMW" });

const expense: BudgetWithProgress = {
  id: "household-spending", householdId: identity.household, name: "Income support purchases", currency: "ZMW",
  categoryId: "household-category", categoryGroupId: null, isFlexBucket: false, budgetDirection: "expense",
  period: "monthly", rolloverEnabled: true, isActive: true, createdAt: date, updatedAt: date,
  amount: money("150.00"), spent: money("50.00"), rolloverIn: money("5.25"), remaining: money("105.25"), percentUsed: 32.21,
};
const income: BudgetWithProgress = {
  ...expense, id: "group-income", name: "Rent", categoryId: null, categoryGroupId: "earnings-group", budgetDirection: "income",
  amount: money("1000.00"), spent: money("900.00"), rolloverIn: money("125.00"), remaining: money("225.00"), percentUsed: 80,
};
const flex: BudgetWithProgress = {
  ...expense, id: "flex", name: "Flex Budget", categoryId: null, isFlexBucket: true, budgetDirection: "expense",
  amount: money("420.00"), spent: money("80.00"), rolloverIn: money("7.00"), remaining: money("347.00"), percentUsed: 18.74,
};
const withheldIncome: UnavailableBudget = {
  id: "withheld-earnings", name: "Refund provision", categoryId: null, categoryGroupId: "refunds-group",
  currency: "USD", budgetDirection: "income",
  reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "An exact conversion for this budget is unavailable" },
};
const withheldExpense: UnavailableBudget = {
  ...withheldIncome, id: "withheld-expense", name: "Salary costs", categoryId: "payroll", categoryGroupId: null,
  budgetDirection: "expense",
};

const get = (path: string) => ({ method: "GET", path, credentials: "include", ...identity });
let client: QueryClient | undefined;
let documentClass: string;

beforeEach(() => {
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
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = documentClass;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(rows: unknown[], unavailableBudgets: unknown[] = [], budgetSystem: BudgetSettings["budgetSystem"] = "flex") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const progress = vi.fn(async (_request: ReturnType<typeof get>) => Response.json({
    success: true, data: rows, meta: { unavailableBudgets },
  }));
  const settings = vi.fn(async (_request: ReturnType<typeof get>) => Response.json({
    success: true, data: { budgetSystem, defaultApplyScope: "this_month" },
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const request = { method, path: url.pathname + url.search, credentials: init?.credentials ?? "",
      subject: headers.get("x-capital-subject") ?? "", household: headers.get("x-capital-household") ?? "" };
    if (method === "GET" && url.pathname === "/api/budgets/progress") return progress(request);
    if (method === "GET" && url.pathname === settingsPath) return settings(request);
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: { settings: {
        userId: identity.subject, theme: "light", currency: "USD", numberFormat: "US", timezone: "Africa/Lusaka",
      } } });
    }
    throw new Error(`Unexpected direction fixture request ${method} ${url.pathname}`);
  });
  render(<QueryClientProvider client={queryClient}><SettingsProvider><BudgetStatusWidget /></SettingsProvider></QueryClientProvider>);
  return { queryClient, progress, settings };
}

async function expectSpending() {
  expect(await screen.findByText("K50.00")).toBeVisible();
  expect(screen.getByText("K155.25")).toBeVisible();
  expect(screen.getByText("Includes K5.25 carried over")).toBeVisible();
  expect(screen.queryByText("K900.00")).not.toBeInTheDocument();
  expect(screen.queryByText("K950.00")).not.toBeInTheDocument();
  expect(screen.queryByText("Includes K130.25 carried over")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
}

function expectNoSpending() {
  expect(screen.queryByText(/You've spent/i)).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(screen.queryByText("You are on track.")).not.toBeInTheDocument();
}

it("keeps positive income and its carry out of spending without dropping it from the shared progress cache", async () => {
  const rows = [income, expense];
  const { queryClient, progress, settings } = setup(rows);
  await expectSpending();
  expect(queryClient.getQueryData(progressKey)).toEqual(rows);
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
  expect(settings).not.toHaveBeenCalled();
});

it("ignores unavailable income for the card but retains it for other readers", async () => {
  const { queryClient, settings } = setup([expense], [withheldIncome]);
  await expectSpending();
  expect(queryClient.getQueryData(withheldKey)).toEqual([withheldIncome]);
  expect(settings).not.toHaveBeenCalled();
});

it("still withholds spending when an expense budget is unavailable", async () => {
  const { settings } = setup([expense], [withheldIncome, withheldExpense]);
  expect(await screen.findByRole("alert")).toHaveTextContent("Budget status unavailable");
  expectNoSpending();
  expect(screen.queryByText("No budgets to show")).not.toBeInTheDocument();
  expect(settings).not.toHaveBeenCalled();
});

it.each([
  { kind: "reported", rows: [income], withheld: [] },
  { kind: "unavailable", rows: [], withheld: [withheldIncome] },
])("shows a safe empty card when all $kind budgets are income", async ({ rows, withheld }) => {
  const { settings } = setup(rows, withheld);
  expect(await screen.findByText("No budgets to show")).toBeVisible();
  expect(screen.getByRole("link", { name: "View budgets" })).toHaveAttribute("href", "/budget");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expectNoSpending();
  expect(settings).not.toHaveBeenCalled();
});

it("uses only the selected flex expense scope when a flex row is present", async () => {
  const { settings } = setup([expense, income, flex], [withheldIncome, withheldExpense]);
  expect(await screen.findByText("K80.00")).toBeVisible();
  expect(screen.getByText("K427.00")).toBeVisible();
  expect(screen.getByText("Includes K7.00 carried over")).toBeVisible();
  expect(screen.getByText(/flex budget\./)).toBeVisible();
  expect(screen.queryByText("K50.00")).not.toBeInTheDocument();
  expect(screen.queryByText("K900.00")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(settings.mock.calls).toEqual([[get(settingsPath)]]);
});

it.each([
  { location: "progress row", rows: [expense, { ...income, budgetDirection: "transfer" }], withheld: [] },
  { location: "unavailable row", rows: [expense], withheld: [{ ...withheldIncome, budgetDirection: null }] },
])("fails visibly for an invalid direction on a $location", async ({ rows, withheld }) => {
  const { settings } = setup(rows, withheld);
  expect(await screen.findByRole("alert")).toHaveTextContent("Budget status unavailable");
  expectNoSpending();
  expect(screen.queryByText("No budgets to show")).not.toBeInTheDocument();
  expect(settings).not.toHaveBeenCalled();
});

it("preserves the older scalar row without guessing its direction from an income-like name", async () => {
  const { settings, progress } = setup([{
    id: "legacy", categoryId: "legacy-category", name: "Income plan", amount: "90.00", spent: "55.00", rolloverIn: "12.25",
  }]);
  expect(await screen.findByText("$55.00")).toBeVisible();
  expect(screen.getByText("$102.25")).toBeVisible();
  expect(screen.getByText("Includes $12.25 carried over")).toBeVisible();
  expect(progress.mock.calls).toEqual([[get(progressPath)]]);
  expect(settings).not.toHaveBeenCalled();
});
