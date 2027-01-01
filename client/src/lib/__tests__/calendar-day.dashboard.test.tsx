/** @vitest-environment jsdom */
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { householdCalendarDate } from "@shared/household-calendar";
import RecentTransactionsWidget from "@/components/dashboard/RecentTransactionsWidget";
import { useLastNMonthsRange } from "@/hooks/use-reports";
import { useTransactions } from "@/hooks/useTransactions";
import type { Transaction } from "@/lib/api";
import {
  setCalendarTimeZone,
  setHouseholdCalendarTimeZone,
  useCalendarDay,
  useCalendarYearMonth,
} from "@/lib/calendarZone";

vi.mock("@/hooks/useTransactions", () => ({ useTransactions: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ timezone: "Africa/Lusaka" }),
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) => `${currency} ${value.toFixed(2)}`,
    formatDate: (date: Date) => date.toDateString(),
  }),
}));

const transactions = vi.mocked(useTransactions);
const HOUR_MS = 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  transactions.mockReset();
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    setHouseholdCalendarTimeZone(null);
    setCalendarTimeZone(null);
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function startAt(instant: string, zone: string) {
  vi.setSystemTime(new Date(instant));
  await act(async () => { setHouseholdCalendarTimeZone(zone); });
}

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

it("updates the mounted rolling range and Recent Transactions at same-month Lusaka midnight", async () => {
  await startAt("2026-07-14T21:59:59.900Z", "Africa/Lusaka");
  const airtime: Transaction = {
    id: "airtime-row", householdId: "calendar-household", accountId: "calendar-account",
    name: "Airtime", date: "2026-07-14", type: "expense", amount: { amount: "5.00", currency: "USD" },
    categoryName: "Phone", isPending: false, isRecurring: false, isPrivate: false,
    isExcludedFromBudget: false, isExcludedFromReports: false,
    createdAt: "2026-07-14T10:00:00Z", updatedAt: "2026-07-14T10:00:00Z",
  };
  transactions.mockReturnValue({
    data: { transactions: [airtime] }, isLoading: false, error: null, refetch: vi.fn(),
  } as unknown as ReturnType<typeof useTransactions>);

  // Mount separately so neither consumer can depend on the other's re-render.
  const range = renderHook(() => useLastNMonthsRange(3));
  render(<RecentTransactionsWidget />);
  expect(range.result.current).toEqual({ from: "2026-05-01", to: "2026-07-14" });
  expect(transactions).toHaveBeenLastCalledWith({ limit: 5, endDate: "2026-07-14" });
  expect(screen.getByRole("button", { name: /^Airtime\s*Today\s*Phone\s*USD -5\.00$/ })).toBeVisible();

  advance(99);
  expect(range.result.current.to).toBe("2026-07-14");
  expect(transactions).toHaveBeenLastCalledWith({ limit: 5, endDate: "2026-07-14" });

  advance(1);
  expect(new Date().toISOString()).toBe("2026-07-14T22:00:00.000Z");
  expect(range.result.current).toEqual({ from: "2026-05-01", to: "2026-07-15" });
  expect(transactions).toHaveBeenLastCalledWith({ limit: 5, endDate: "2026-07-15" });
  expect(screen.getByRole("button", { name: /^Airtime\s*Yesterday\s*Phone\s*USD -5\.00$/ })).toBeVisible();
});

it("moves both ends of a mounted rolling range on the household's first day of the month", async () => {
  await startAt("2026-07-31T21:59:59.900Z", "Africa/Lusaka");
  const { result } = renderHook(() => useLastNMonthsRange(3));
  expect(result.current).toEqual({ from: "2026-05-01", to: "2026-07-31" });
  advance(100);
  expect(new Date().toISOString()).toBe("2026-07-31T22:00:00.000Z");
  expect(result.current).toEqual({ from: "2026-06-01", to: "2026-08-01" });
});

it.each(["focus", "pageshow", "visibilitychange"])("recovers a missed rollover on %s and rearms midnight", async event => {
  await startAt("2026-07-14T10:00:00Z", "Africa/Lusaka");
  const { result } = renderHook(() => useLastNMonthsRange(3));
  expect(result.current.to).toBe("2026-07-14");

  // Moving the system clock does not fire pending timers, as on a suspended tab.
  vi.setSystemTime(new Date("2026-07-17T21:59:59.900Z"));
  expect(result.current.to).toBe("2026-07-14");
  if (event === "visibilitychange") vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const target = event === "visibilitychange" ? document : window;
  act(() => { target.dispatchEvent(new Event(event)); });
  expect(result.current).toEqual({ from: "2026-05-01", to: "2026-07-17" });

  advance(100);
  expect(result.current.to).toBe("2026-07-18");
});

it.each([
  { season: "spring-forward", start: "2026-03-08T04:59:59.900Z", first: "2026-03-08", next: "2026-03-09", hours: 23 },
  { season: "fall-back", start: "2026-11-01T03:59:59.900Z", first: "2026-11-01", next: "2026-11-02", hours: 25 },
])("uses the local midnight after a $season day", async ({ start, first, next, hours }) => {
  await startAt(start, "America/New_York");
  const { result } = renderHook(useCalendarDay);
  advance(100);
  expect(result.current).toBe(first);
  advance(hours * HOUR_MS - 1);
  expect(result.current).toBe(first);
  advance(1);
  expect(result.current).toBe(next);
});

it("rearms for a new effective zone even when both zones initially have the same date", async () => {
  vi.setSystemTime(new Date("2026-07-15T21:59:59.900Z"));
  await act(async () => { setCalendarTimeZone("UTC"); });
  const { result } = renderHook(useCalendarDay);
  expect(result.current).toBe("2026-07-15");

  await act(async () => {
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    setCalendarTimeZone("America/New_York");
  });
  expect(result.current).toBe("2026-07-15");
  advance(100);
  expect(result.current).toBe("2026-07-16");

  await act(async () => { setHouseholdCalendarTimeZone(null); });
  expect(result.current).toBe("2026-07-15");
  const browserZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const browserDay = householdCalendarDate(new Date(), browserZone);
  const differentZone = browserDay === "2026-07-15" ? "Africa/Lusaka" : "America/New_York";
  await act(async () => { setCalendarTimeZone(differentZone); });
  expect(result.current).not.toBe(browserDay);
  await act(async () => { setCalendarTimeZone(null); });
  expect(result.current).toBe(browserDay);
});

it("shares one rollover timer and detaches wake listeners when the last reader unmounts", async () => {
  await startAt("2026-07-14T21:59:59.900Z", "Africa/Lusaka");
  const addWindow = vi.spyOn(window, "addEventListener");
  const removeWindow = vi.spyOn(window, "removeEventListener");
  const addDocument = vi.spyOn(document, "addEventListener");
  const removeDocument = vi.spyOn(document, "removeEventListener");
  const day = renderHook(useCalendarDay);
  const range = renderHook(() => useLastNMonthsRange(3));
  const month = renderHook(useCalendarYearMonth);
  expect(vi.getTimerCount()).toBe(1);
  const focus = addWindow.mock.calls.filter(([event]) => event === "focus");
  const show = addWindow.mock.calls.filter(([event]) => event === "pageshow");
  const visibility = addDocument.mock.calls.filter(([event]) => event === "visibilitychange");
  expect(focus).toHaveLength(1);
  expect(show).toHaveLength(1);
  expect(visibility).toHaveLength(1);

  day.unmount();
  range.unmount();
  expect(vi.getTimerCount()).toBe(1);
  month.unmount();
  expect(vi.getTimerCount()).toBe(0);
  expect(removeWindow).toHaveBeenCalledWith("focus", focus[0][1]);
  expect(removeWindow).toHaveBeenCalledWith("pageshow", show[0][1]);
  expect(removeDocument).toHaveBeenCalledWith("visibilitychange", visibility[0][1]);
});
