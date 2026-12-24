/**
 * NEW-15 Budget page month witness.
 * Run in separate processes started in UTC and America/Los_Angeles to
 * reproduce the boundary. Both viewers are still in March at this instant.
 */
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HouseholdCalendarZone } from "@/components/session/HouseholdCalendarZone";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { Category, CategoryGroup, DisplaySettings, HouseholdData } from "@/hooks/use-settings";
import type { MoneyDto } from "@shared/money";
import { budgetKeys, type BudgetForecastData, type BudgetSettings } from "@/hooks/useBudgets";
import { unavailableBudgetsKey } from "@/hooks/useUnavailableBudgets";
import { unbudgetedSpendKey, type UnbudgetedSpend } from "@/hooks/useUnbudgetedSpend";
import { calendarToday, setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { protectedFetch } from "@/lib/protected-fetch";
import { useBudgetPageData } from "../useBudgetPageData";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn<typeof protectedFetch>() }));

const boundary = new Date("2026-03-31T22:30:00Z");
const midMonth = new Date("2026-04-15T17:00:00Z");
const timestamp = "2026-03-01T00:00:00Z";
const savedHousehold: HouseholdData = {
  household: {
    id: "budget-calendar-household",
    name: "Budget calendar household",
    currency: "ZMW",
    fiscalYearStartMonth: 1,
    timeZone: "Africa/Lusaka",
    createdAt: timestamp,
    updatedAt: timestamp,
  },
  preferences: null,
};
const displaySettings: DisplaySettings = {
  userId: "budget-calendar-member",
  theme: "light",
  currency: "USD",
  locale: "en-US",
  timezone: "UTC",
  numberFormat: "US",
  dateFormat: "MM/DD/YYYY",
  currencyPosition: "before",
  firstDayOfWeek: "Sunday",
  viewMode: "comfortable",
  dashboardWidgets: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const budgetSettings: BudgetSettings = {
  budgetSystem: "category",
  defaultApplyScope: "all_future",
};
const februarySpend: MoneyDto = { amount: "28.00", currency: "ZMW" };
const marchSpend: MoneyDto = { amount: "31.00", currency: "ZMW" };
const aprilSpend: MoneyDto = { amount: "30.00", currency: "ZMW" };
const spendByMonth = new Map([
  [2, februarySpend],
  [3, marchSpend],
  [4, aprilSpend],
]);
const progressPath = "/api/budgets/progress";
const householdPath = "/api/household/general";
const emptyForecast: BudgetForecastData = { range: [], budgets: [] };
const emptyCategories: { categories: Category[]; groups: CategoryGroup[] } = {
  categories: [],
  groups: [],
};

let client: QueryClient;
let householdRead: Promise<HouseholdData>;

function envelope<T>(data: T): Response {
  return Response.json({ success: true, data });
}

function mountBudget() {
  function Providers({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <SettingsProvider>
          <HouseholdCalendarZone>{children}</HouseholdCalendarZone>
        </SettingsProvider>
      </QueryClientProvider>
    );
  }
  return renderHook(() => useBudgetPageData(), { wrapper: Providers });
}

function holdHouseholdRead() {
  let deliver!: (household: HouseholdData) => void;
  householdRead = new Promise((resolve) => { deliver = resolve; });
  return () => deliver(savedHousehold);
}

type BudgetView = ReturnType<typeof mountBudget>;

async function expectHouseholdReadPending(view: BudgetView) {
  await waitFor(() => {
    expect(vi.mocked(protectedFetch).mock.calls.some(([input]) => input === householdPath)).toBe(true);
    expect(client.getQueryState(["household"])).toMatchObject({
      status: "pending",
      fetchStatus: "fetching",
      data: undefined,
    });
    expect(view.result.current.householdCurrency).toBeUndefined();
    expect(calendarToday()).toBe("2026-03-31");
    expect(view.result.current).toMatchObject({ selectedYear: 2026, selectedMonth: 3 });
  });
}

async function deliverHouseholdZone(view: BudgetView, deliver: () => void) {
  await act(async () => { deliver(); });
  await waitFor(() => {
    expect(client.getQueryState(["household"])).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      data: savedHousehold,
    });
    expect(view.result.current.householdCurrency).toBe("ZMW");
    expect(calendarToday()).toBe("2026-04-01");
  });
}

function capturePeriodRequests(pathname: string) {
  return vi.mocked(protectedFetch).mock.calls
    .map(([input]) => new URL(String(input), "https://budget.test"))
    .filter((url) => url.pathname === pathname)
    .map(({ searchParams }) => ({
      year: searchParams.get("year"),
      month: searchParams.get("month"),
    }));
}

function expectSelectedAndQueriedMonth(view: BudgetView, year: number, month: number) {
  expect(view.result.current).toMatchObject({ selectedYear: year, selectedMonth: month });

  // Read subscribed query keys so a return to a cached month is observable.
  const activeKeys = client.getQueryCache().getAll()
    .filter((query) => query.getObserversCount() > 0)
    .map((query) => query.queryKey);
  expect(activeKeys).toEqual(expect.arrayContaining([
    [...budgetKeys.progress(year, month), "Africa/Lusaka:" + calendarToday()],
    budgetKeys.forecast(year, month, 8),
    [...unavailableBudgetsKey(year, month), "Africa/Lusaka:" + calendarToday()],
    [...unbudgetedSpendKey(year, month), "Africa/Lusaka:" + calendarToday()],
  ]));

  const categoryKeys = activeKeys.filter(([scope]) => scope === "categories");
  expect(categoryKeys).toHaveLength(1);
  expect(JSON.parse(String(categoryKeys[0][1]))).toEqual({
    includeArchived: false,
    includeStats: true,
    year,
    month,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(boundary);
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
    },
  });
  client.setQueryData(["displaySettings"], displaySettings);
  householdRead = Promise.resolve(savedHousehold);
  vi.mocked(protectedFetch).mockReset().mockImplementation(async (input, init) => {
    const url = new URL(String(input), "https://budget.test");
    if ((init?.method ?? "GET") !== "GET") {
      throw new Error("This month-selection fixture accepts only GET requests.");
    }
    switch (url.pathname) {
      case householdPath:
        return envelope(await householdRead);
      case progressPath: {
        const unbudgetedSpent: UnbudgetedSpend = {
          expense: url.searchParams.get("year") === "2026"
            ? spendByMonth.get(Number(url.searchParams.get("month")))
            : undefined,
        };
        return Response.json({ success: true, data: [], meta: { unbudgetedSpent } });
      }
      case "/api/goals":
        return envelope([]);
      case "/api/budgets/settings":
        return envelope(budgetSettings);
      case "/api/budgets/forecast":
        return envelope(emptyForecast);
      case "/api/categories":
        return envelope(emptyCategories);
      default:
        throw new Error("Unexpected Budget fixture read " + url.pathname);
    }
  });
});

afterEach(async () => {
  cleanup();
  client.clear();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  vi.useRealTimers();
  await Promise.resolve(); // Calendar store notifications use a microtask.
});

describe("useBudgetPageData household month", () => {
  it("opens April and requests April data when the saved Lusaka zone is ready", async () => {
    client.setQueryData(["household"], savedHousehold);
    const view = mountBudget();
    expect(calendarToday()).toBe("2026-04-01");

    const initialReads = () => ({
      progress: capturePeriodRequests(progressPath),
      forecast: capturePeriodRequests("/api/budgets/forecast"),
      categoryStats: capturePeriodRequests("/api/categories"),
    });
    await waitFor(() => {
      expect(Object.values(initialReads()).every((reads) => reads.length > 0)).toBe(true);
    });

    const { selectedYear, selectedMonth, todayYear, todayMonth } = view.result.current;
    const april = [{ year: "2026", month: "4" }];
    expect({ selectedYear, selectedMonth, todayYear, todayMonth, reads: initialReads() }).toEqual({
      selectedYear: 2026,
      selectedMonth: 4,
      todayYear: 2026,
      todayMonth: 4,
      reads: { progress: april, forecast: april, categoryStats: april },
    });
    expectSelectedAndQueriedMonth(view, 2026, 4);
  });

  it("resets a manually selected prior month to Lusaka's April", () => {
    client.setQueryData(["household"], savedHousehold);
    const view = mountBudget();
    const priorMonth = view.result.current.selectedMonth - 1;
    act(() => view.result.current.shiftMonth(-1));
    expectSelectedAndQueriedMonth(view, 2026, priorMonth);

    act(() => view.result.current.resetToToday());

    expectSelectedAndQueriedMonth(view, 2026, 4);
  });

  it("moves the untouched default and its reads to April when the saved zone arrives", async () => {
    const deliver = holdHouseholdRead();
    const view = mountBudget();
    await expectHouseholdReadPending(view);
    const progressReadsBeforeRelease = capturePeriodRequests(progressPath).length;

    await deliverHouseholdZone(view, deliver);

    await waitFor(() => {
      expectSelectedAndQueriedMonth(view, 2026, 4);
      expect(capturePeriodRequests(progressPath).slice(progressReadsBeforeRelease))
        .toContainEqual({ year: "2026", month: "4" });
      expect(view.result.current.unbudgetedSpend.expense).toEqual(aprilSpend);
    });
  });

  it("retains a manually selected prior month and its cached data when the saved zone arrives", async () => {
    // Seed a previous visit under the saved household zone.
    const recognitionDay = "Africa/Lusaka:2026-04-01";
    client.setQueryData([...budgetKeys.progress(2026, 2), recognitionDay], []);
    client.setQueryData([...unbudgetedSpendKey(2026, 2), recognitionDay], { expense: februarySpend });
    const deliver = holdHouseholdRead();
    const view = mountBudget();
    await expectHouseholdReadPending(view);
    act(() => view.result.current.shiftMonth(-1));
    expect(view.result.current).toMatchObject({ selectedYear: 2026, selectedMonth: 2 });

    await deliverHouseholdZone(view, deliver);

    await waitFor(() => {
      expectSelectedAndQueriedMonth(view, 2026, 2);
      expect(view.result.current.unbudgetedSpend.expense).toEqual(februarySpend);
    });
  });

  it("keeps the selected and queried month on an ordinary mid-April day", async () => {
    vi.setSystemTime(midMonth);
    client.setQueryData(["household"], savedHousehold);
    const view = mountBudget();
    expectSelectedAndQueriedMonth(view, 2026, 4);
    await waitFor(() => expect(view.result.current.unbudgetedSpend.expense).toEqual(aprilSpend));

    act(() => view.result.current.shiftMonth(-1));
    view.rerender();

    expectSelectedAndQueriedMonth(view, 2026, 3);
    await waitFor(() => expect(view.result.current.unbudgetedSpend.expense).toEqual(marchSpend));
  });
});
