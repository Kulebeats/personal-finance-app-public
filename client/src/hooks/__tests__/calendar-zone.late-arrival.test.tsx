/**
 * @vitest-environment jsdom
 *
 * NEW-15: financial periods re-derive when the household zone arrives after
 * the first render, and the household zone wins over the display zone.
 *
 * Runs in the client-tz-new-york project. At 2026-09-30T22:30Z it is already
 * 1 October in Lusaka and still 30 September in New York.
 */
import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiCall } from "@/lib/api";
import { calendarMonthRange, setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { useCurrentMonthRange, useLastNMonthsRange } from "../use-reports";
import { useCurrentMonthBudgets } from "../useBudgets";

vi.mock("@/lib/api", () => ({ apiCall: vi.fn() }));

function wrapperFor(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function activeProgressKeys(client: QueryClient) {
  return client.getQueryCache().findAll({ queryKey: ["budgets", "progress"], type: "active" })
    .map(query => query.queryKey);
}

function unavailableBudget(id: string) {
  return {
    id, name: id, currency: "USD", categoryId: id, categoryGroupId: null,
    reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "Currency mismatch" },
  };
}

describe("financial periods in the household calendar zone", () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-09-30T22:30:00Z"));
    vi.mocked(apiCall).mockReset().mockImplementation(() => new Promise(() => {}));
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  });

  afterEach(() => {
    cleanup();
    client.clear();
    setHouseholdCalendarTimeZone(null);
    setCalendarTimeZone(null);
    vi.useRealTimers();
  });

  it("the household zone wins over the member's display zone", () => {
    setCalendarTimeZone("America/New_York");
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    expect(calendarMonthRange()).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    setHouseholdCalendarTimeZone(null);
    expect(calendarMonthRange()).toEqual({ from: "2026-09-01", to: "2026-09-30" });
  });

  it("report month and rolling ranges follow a household zone that arrives late", async () => {
    const month = renderHook(() => useCurrentMonthRange());
    const lastThree = renderHook(() => useLastNMonthsRange(3));
    expect(month.result.current).toEqual({ from: "2026-09-01", to: "2026-09-30" });

    await act(async () => setHouseholdCalendarTimeZone("Africa/Lusaka"));
    expect(month.result.current).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(lastThree.result.current).toEqual({ from: "2026-08-01", to: "2026-10-01" });
  });

  it("the current budget month follows a household zone that arrives late", async () => {
    setCalendarTimeZone("America/New_York");
    renderHook(() => useCurrentMonthBudgets(), { wrapper: wrapperFor(client) });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 9, "UTC:2026-09-30"]]);

    await act(async () => setHouseholdCalendarTimeZone("Africa/Lusaka"));
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 10, "Africa/Lusaka:2026-10-01"]]);
  });

  it("refreshes the same displayed month at Lusaka midnight and scopes unavailable rows to the fresh day", async () => {
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    vi.setSystemTime(new Date("2026-11-11T21:59:59.750Z"));
    const before = "Africa/Lusaka:2026-11-11";
    const after = "Africa/Lusaka:2026-11-12";
    const oldRow = unavailableBudget("previous-day");
    const newRow = unavailableBudget("current-day");
    const oldUnavailableKey = ["budgets", "progress-unavailable", 2026, 11, before];
    const newUnavailableKey = ["budgets", "progress-unavailable", 2026, 11, after];
    client.setQueryData(["budgets", "progress", 2026, 11, before], []);
    client.setQueryData(oldUnavailableKey, [oldRow]);

    const reply = { success: true, data: [], meta: { unavailableBudgets: [newRow] } };
    let resolve!: (value: typeof reply) => void;
    vi.mocked(apiCall).mockReturnValueOnce(new Promise<typeof reply>(done => { resolve = done; }));
    const { result } = renderHook(() => useCurrentMonthBudgets(), { wrapper: wrapperFor(client) });

    act(() => { vi.advanceTimersByTime(249); });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 11, before]]);
    expect(result.current.unavailableBudgets).toEqual([oldRow]);
    expect(apiCall).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(1); });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 11, after]]);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.unavailableBudgets).toEqual([]);
    expect(apiCall).toHaveBeenCalledExactlyOnceWith("/budgets/progress?year=2026&month=11", {
      signal: expect.any(AbortSignal),
    });

    await act(async () => {
      resolve(reply);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.unavailableBudgets).toEqual([newRow]);
    expect(client.getQueryData(newUnavailableKey)).toEqual([newRow]);
    expect(client.getQueryData(oldUnavailableKey)).toEqual([oldRow]);
  });

  it("switches the displayed month and recognition day together at Lusaka month rollover", () => {
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    vi.setSystemTime(new Date("2026-09-30T21:59:59.750Z"));
    renderHook(() => useCurrentMonthBudgets(), { wrapper: wrapperFor(client) });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 9, "Africa/Lusaka:2026-09-30"]]);

    act(() => { vi.advanceTimersByTime(250); });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 10, "Africa/Lusaka:2026-10-01"]]);
  });

  it("resynchronizes the legacy UTC recognition day on focus while the New York display month stays September", () => {
    setCalendarTimeZone("America/New_York");
    vi.setSystemTime(new Date("2026-09-30T23:59:50Z"));
    renderHook(() => useCurrentMonthBudgets(), { wrapper: wrapperFor(client) });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 9, "UTC:2026-09-30"]]);

    act(() => {
      vi.setSystemTime(new Date("2026-10-01T00:10:00Z"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(activeProgressKeys(client)).toEqual([["budgets", "progress", 2026, 9, "UTC:2026-10-01"]]);
  });
});
