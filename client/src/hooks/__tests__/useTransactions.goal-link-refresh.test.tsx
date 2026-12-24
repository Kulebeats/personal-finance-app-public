/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/csrf";
import { useGoal, useGoalContributions, useGoalTransactions, useGoals } from "../useGoals";
import { useReportsGoalsProgress, useReportsNetWorth } from "../use-reports";
import { useUpdateTransaction } from "../useTransactions";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  USE_MOCK_DATA: false,
}));

const USD = { amount: "10.00", currency: "USD" };
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const goalId = "00000000-0000-4000-8000-000000000011";
const transactionId = "00000000-0000-4000-8000-000000000012";
const sourceDate = "2025-08-19";
const updatedDate = "2025-08-20";
const goalPath = `/api/goals/${goalId}`;
const reportPath = "/api/reports/goals/progress";
const netWorthPath = "/api/reports/net-worth";
const ok = (data: unknown) => Response.json({ success: true, data });

function goalResponse(edited: boolean) {
  return {
    id: goalId, name: "FX savings", type: "save_up", currency: "ZMW",
    currentAmount: zmw(edited ? "35.00" : "30.00"), targetAmount: zmw("1000.00"),
    progressAvailability: "available",
  };
}

function reportResponse(edited: boolean) {
  return {
    goals: [{ ...goalResponse(edited), progress: edited ? 3.5 : 3, onTrack: true }],
    summary: { totalGoals: 1, onTrackCount: 1, behindCount: 0, completedCount: 0 },
  };
}

function mountEdit({ refuse = false, holdFirstReads = false } = {}) {
  clearCsrfToken();
  const heldGoal = Promise.withResolvers<Response>();
  const heldReport = Promise.withResolvers<Response>();
  const counts = new Map<string, number>();
  const reads = (path: string) => counts.get(path) ?? 0;
  let edited = false;
  const edit = vi.fn();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-date-edit" });
    if (pathname === `/api/transactions/${transactionId}` && init?.method === "PUT") {
      expect(new Headers(init.headers).get("x-csrf-token")).toBe("synthetic-date-edit");
      edit(JSON.parse(String(init.body)));
      if (refuse) {
        return Response.json({ success: false, error: { code: "MISSING_FX_RATE", message: "Missing rate" } }, { status: 422 });
      }
      edited = true;
      return ok({ id: transactionId, date: updatedDate, amount: USD, currency: "USD", name: "USD income" });
    }
    counts.set(pathname, reads(pathname) + 1);
    if (pathname === "/api/goals") return ok([goalResponse(edited)]);
    if (pathname === goalPath) return holdFirstReads && reads(pathname) === 1 ? heldGoal.promise : ok(goalResponse(edited));
    if (pathname === reportPath) return holdFirstReads && reads(pathname) === 1 ? heldReport.promise : ok(reportResponse(edited));
    if (pathname === netWorthPath) return ok({ latest: { netWorth: zmw("105.00") } });
    const date = edited ? updatedDate : sourceDate;
    const amount = edited ? "30.00" : "25.00";
    if (pathname === `${goalPath}/transactions`) {
      return ok([{ transactionId, amount: zmw(amount), transaction: { date } }]);
    }
    if (pathname === `${goalPath}/contributions`) return ok([{ transactionId, amount, date }]);
    throw new Error(`Unexpected transaction date-edit request: ${pathname}`);
  });

  const client = new QueryClient({ defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
  } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => ({
    list: useGoals({ includeCompleted: true }),
    detail: useGoal(goalId),
    links: useGoalTransactions(goalId),
    contributions: useGoalContributions(goalId),
    report: useReportsGoalsProgress(),
    netWorth: useReportsNetWorth({ from: "2025-08-01", to: "2025-08-31" }),
    edit: useUpdateTransaction(),
  }), { wrapper });
  const oldGoalResponse = ok(goalResponse(false));
  const oldReportResponse = ok(reportResponse(false));
  const readOldGoal = vi.spyOn(oldGoalResponse, "json");
  const readOldReport = vi.spyOn(oldReportResponse, "json");
  const releaseOldReads = () => {
    heldGoal.resolve(oldGoalResponse);
    heldReport.resolve(oldReportResponse);
  };
  return { result, reads, edit, readOldGoal, readOldReport, releaseOldReads };
}

afterEach(() => {
  cleanup();
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it("refreshes mounted goal values and goal progress reports after a date-only transaction save", async () => {
  const { result, reads, edit } = mountEdit();
  await waitFor(() => {
    expect(result.current.list.data?.[0]?.currentAmount).toBe("30.00");
    expect(result.current.detail.data?.currentAmount).toBe("30.00");
    expect(result.current.links.data?.[0]).toMatchObject({ amount: zmw("25.00"), transaction: { date: sourceDate } });
    expect(result.current.contributions.data?.[0]).toMatchObject({ amount: "25.00", date: sourceDate });
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("30.00"));
    expect(result.current.netWorth.data?.latest.netWorth).toEqual(zmw("105.00"));
  });

  await act(async () => {
    expect(await result.current.edit.mutateAsync({ id: transactionId, data: { date: updatedDate } }))
      .toMatchObject({ date: updatedDate, amount: USD });
  });
  expect(edit).toHaveBeenCalledExactlyOnceWith({ date: updatedDate });
  await waitFor(() => {
    expect(result.current.list.data?.[0]?.currentAmount).toBe("35.00");
    expect(result.current.detail.data?.currentAmount).toBe("35.00");
    expect(result.current.links.data?.[0]).toMatchObject({ amount: zmw("30.00"), transaction: { date: updatedDate } });
    expect(result.current.contributions.data?.[0]).toMatchObject({ amount: "30.00", date: updatedDate });
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("35.00"));
    expect(reads(netWorthPath)).toBe(2);
  });
});

it("replaces pending first goal and report reads that began before the date save", async () => {
  const { result, reads, readOldGoal, readOldReport, releaseOldReads } = mountEdit({ holdFirstReads: true });
  try {
    await waitFor(() => {
      expect(reads(goalPath)).toBe(1);
      expect(reads(reportPath)).toBe(1);
    });
    expect(result.current.detail.data).toBeUndefined();
    expect(result.current.report.data).toBeUndefined();

    await act(async () => { await result.current.edit.mutateAsync({ id: transactionId, data: { date: updatedDate } }); });
    await waitFor(() => {
      expect(result.current.detail.data?.currentAmount).toBe("35.00");
      expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("35.00"));
    });

    await act(async () => releaseOldReads());
    expect(readOldGoal).toHaveBeenCalledOnce();
    expect(readOldReport).toHaveBeenCalledOnce();
    expect(reads(goalPath)).toBe(2);
    expect(reads(reportPath)).toBe(2);
    expect(result.current.detail.data?.currentAmount).toBe("35.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("35.00"));
  } finally {
    releaseOldReads();
  }
});

it("keeps the current goal and report reads when the server refuses the date edit", async () => {
  const { result, reads, edit } = mountEdit({ refuse: true });
  await waitFor(() => {
    expect(result.current.detail.data?.currentAmount).toBe("30.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("30.00"));
  });

  await act(async () => {
    await expect(result.current.edit.mutateAsync({ id: transactionId, data: { date: updatedDate } }))
      .rejects.toMatchObject({ status: 422, code: "MISSING_FX_RATE" });
  });

  expect(edit).toHaveBeenCalledExactlyOnceWith({ date: updatedDate });
  expect(reads(goalPath)).toBe(1);
  expect(reads(reportPath)).toBe(1);
  expect(result.current.detail.data?.currentAmount).toBe("30.00");
  expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("30.00"));
});
