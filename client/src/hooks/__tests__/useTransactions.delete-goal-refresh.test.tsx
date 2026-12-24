/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { useTransactionSelection } from "@/features/transactions/hooks/useTransactionSelection";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient, retireDataClient } from "@/lib/queryClient";
import { useTransactionBulkMutations } from "@/pages/Transactions/useTransactionMutations";
import { goalKeys, useGoal, useGoalContributions, useGoalTransactions } from "../useGoals";
import { reportKeys, useReportsGoalsProgress } from "../use-reports";
import { useDeleteTransaction } from "../useTransactions";

const { transactionToast } = vi.hoisted(() => ({ transactionToast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: transactionToast }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  USE_MOCK_DATA: false,
}));

const goalId = "00000000-0000-4000-8000-000000000031";
const removedId = "00000000-0000-4000-8000-000000000032";
const siblingId = "00000000-0000-4000-8000-000000000033";
const goalPath = `/api/goals/${goalId}`;
const reportPath = "/api/reports/goals/progress";
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const ok = (data: unknown) => Response.json({ success: true, data });
const clients: ReturnType<typeof createDataQueryClient>[] = [];
type DeleteKind = "single" | "bulk";

function goal(deleted: boolean) {
  return {
    id: goalId, name: "Savings", type: "save_up", currency: "ZMW", progressAvailability: "available",
    currentAmount: zmw(deleted ? "12.00" : "37.00"), targetAmount: zmw("100.00"),
  };
}

function report(deleted: boolean) {
  return {
    goals: [{ ...goal(deleted), onTrack: true, progress: deleted ? 12 : 37 }],
    summary: { totalGoals: 1, onTrackCount: 1, behindCount: 0, completedCount: 0 },
  };
}

function openSession(subject: string) {
  const operation = createOperationLifetime({ subject, household: "delete-refresh-household" });
  activateOperationLifetime(operation);
  const client = createDataQueryClient(undefined, operation);
  clients.push(client);
  return { operation, client };
}

function mountDelete(kind: DeleteKind, { ambiguous = false, holdFirstReads = false, holdReply = false } = {}) {
  const { operation, client } = openSession("delete-actor");
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({
    queries: { ...defaults.queries, refetchOnWindowFocus: false, refetchOnReconnect: false },
    mutations: { retry: 1, retryDelay: 0 },
  });
  const oldGoal = Promise.withResolvers<Response>();
  const oldReport = Promise.withResolvers<Response>();
  const reply = Promise.withResolvers<void>();
  const reads = new Map<string, number>();
  const write = vi.fn();
  let deleted = false;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname === "/api/csrf-token") return Response.json({ csrfToken: "delete-refresh-csrf" });
    if (init?.method === "DELETE") {
      const headers = new Headers(init.headers);
      expect(headers.get("x-capital-subject")).toBe("delete-actor");
      expect(headers.get("x-csrf-token")).toBe("delete-refresh-csrf");
      expect(pathname).toBe(kind === "bulk" ? "/api/transactions/bulk" : `/api/transactions/${removedId}`);
      write(pathname, init.body ? JSON.parse(String(init.body)) : undefined);
      deleted = true;
      if (holdReply) await reply.promise;
      if (kind === "bulk") {
        return ok({
          successCount: ambiguous ? 0 : 1, totalCount: 2,
          results: [{ id: removedId, success: !ambiguous }, { id: siblingId, success: false }],
        });
      }
      return ambiguous
        ? Response.json({ success: false, error: { code: "INTERNAL_ERROR", message: "Private cache detail" } }, { status: 503 })
        : ok({ message: "Transaction deleted successfully" });
    }

    reads.set(pathname, (reads.get(pathname) ?? 0) + 1);
    if (pathname === goalPath) return holdFirstReads && reads.get(pathname) === 1 ? oldGoal.promise : ok(goal(deleted));
    if (pathname === reportPath) return holdFirstReads && reads.get(pathname) === 1 ? oldReport.promise : ok(report(deleted));
    const visible = deleted ? [[siblingId, "7.00"]] : [[removedId, "25.00"], [siblingId, "7.00"]];
    if (pathname === `${goalPath}/transactions`) return ok(visible.map(([transactionId, amount]) => ({ transactionId, amount: zmw(amount) })));
    if (pathname === `${goalPath}/contributions`) return ok(visible.map(([transactionId, amount]) => ({ transactionId, amount })));
    throw new Error(`Unexpected linked delete request: ${pathname}`);
  });

  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result, unmount } = renderHook(() => {
    const selection = useTransactionSelection([]);
    const bulk = useTransactionBulkMutations(selection.clearSelection, selection.clearSelectionIfCurrent);
    return {
      selection, single: useDeleteTransaction(), bulk: bulk.bulkDeleteMutation,
      detail: useGoal(goalId), links: useGoalTransactions(goalId),
      contributions: useGoalContributions(goalId), report: useReportsGoalsProgress(),
    };
  }, { wrapper });
  act(() => {
    result.current.selection.toggleSelection(removedId);
    if (kind === "bulk") result.current.selection.toggleSelection(siblingId);
  });
  const submit = () => kind === "bulk"
    ? result.current.bulk.mutateAsync(result.current.selection.selectedIds)
    : result.current.single.mutateAsync(removedId);
  const oldGoalResponse = ok(goal(false));
  const oldReportResponse = ok(report(false));
  const readOldGoal = vi.spyOn(oldGoalResponse, "json");
  const readOldReport = vi.spyOn(oldReportResponse, "json");
  const releaseOldReads = () => {
    oldGoal.resolve(oldGoalResponse);
    oldReport.resolve(oldReportResponse);
  };
  return { result, reads, write, submit, reply, operation, client, unmount, readOldGoal, readOldReport, releaseOldReads };
}

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  for (const client of clients.splice(0)) retireDataClient(client);
  clearCsrfToken();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(["single", "bulk"] as const)("reconciles a %s delete before older first goal and report reads finish", async (kind) => {
  const fixture = mountDelete(kind, { holdFirstReads: true, holdReply: true });
  const { result, reads, submit, write, reply, readOldGoal, readOldReport, releaseOldReads } = fixture;
  try {
    await waitFor(() => {
      expect(reads.get(goalPath)).toBe(1);
      expect(reads.get(reportPath)).toBe(1);
      expect(result.current.links.data?.map((link) => link.transactionId)).toEqual([removedId, siblingId]);
    });
    const { finished } = await act(async () => ({ finished: submit() }));
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    if (kind === "bulk") {
      act(() => {
        result.current.selection.clearSelection();
        result.current.selection.toggleSelection("newer-selection");
      });
    }
    await act(async () => { reply.resolve(); await finished; });

    await waitFor(() => {
      expect(result.current.detail.data?.currentAmount).toBe("12.00");
      expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("12.00"));
      expect(result.current.links.data?.map((link) => link.transactionId)).toEqual([siblingId]);
      expect(result.current.contributions.data).toEqual([{ transactionId: siblingId, amount: "7.00" }]);
    });
    if (kind === "bulk") {
      expect(write).toHaveBeenCalledExactlyOnceWith("/api/transactions/bulk", { transactionIds: [removedId, siblingId] });
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith("1 of 2 deletion requests confirmed");
      expect(result.current.selection.selectedIds).toEqual(new Set(["newer-selection"]));
    } else {
      expect(write).toHaveBeenCalledExactlyOnceWith(`/api/transactions/${removedId}`, undefined);
      expect(transactionToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Transaction deleted" }));
    }

    await act(async () => releaseOldReads());
    await waitFor(() => {
      expect(readOldGoal).toHaveBeenCalledOnce();
      expect(readOldReport).toHaveBeenCalledOnce();
    });
    expect(reads.get(goalPath)).toBe(2);
    expect(reads.get(reportPath)).toBe(2);
    expect(result.current.detail.data?.currentAmount).toBe("12.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("12.00"));
  } finally {
    reply.resolve();
    releaseOldReads();
  }
});

it.each(["single", "bulk"] as const)("reads back a committed %s delete whose response did not confirm it", async (kind) => {
  const { result, submit, write } = mountDelete(kind, { ambiguous: true });
  await waitFor(() => {
    expect(result.current.detail.data?.currentAmount).toBe("37.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("37.00"));
  });
  await act(async () => {
    if (kind === "single") await expect(submit()).rejects.toMatchObject({ status: 503 });
    else await expect(submit()).resolves.toMatchObject({ successCount: 0, totalCount: 2 });
  });

  await waitFor(() => {
    expect(result.current.detail.data?.currentAmount).toBe("12.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("12.00"));
    expect(result.current.links.data?.map((link) => link.transactionId)).toEqual([siblingId]);
  });
  expect(write).toHaveBeenCalledOnce();
  expect(toast.success).not.toHaveBeenCalled();
  if (kind === "bulk") expect(toast.error).toHaveBeenCalledExactlyOnceWith("0 of 2 deletion requests confirmed");
  else expect(transactionToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Could not confirm the deletion" }));
});

it.each(["single", "bulk"] as const)("stops a %s delete refresh when its session retires during cancellation", async (kind) => {
  const { client, operation, reads, result, submit, unmount } = mountDelete(kind);
  const release = Promise.withResolvers<void>();
  const cancelQueries = client.cancelQueries.bind(client);
  const cancel = vi.spyOn(client, "cancelQueries").mockImplementation((filters, options) => {
    const canceled = cancelQueries(filters, options);
    return filters?.queryKey?.[0] === "goals" ? canceled.then(() => release.promise) : canceled;
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  try {
    await waitFor(() => {
      expect(result.current.detail.data?.currentAmount).toBe("37.00");
      expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("37.00"));
    });
    const { finished } = await act(async () => ({ finished: submit() }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ queryKey: ["goals"] }));

    unmount();
    retireOperationLifetime(operation);
    retireDataClient(client);
    const { client: replacement } = openSession("replacement-actor");
    const replacementGoal = { ...goal(false), currentAmount: zmw("99.00") };
    const replacementReport = { ...report(false), goals: [] };
    const reportKey = reportKeys.goalsProgress({ timezone: "Africa/Lusaka" });
    replacement.setQueryData(goalKeys.detail(goalId), replacementGoal);
    replacement.setQueryData(reportKey, replacementReport);
    await act(async () => { release.resolve(); await finished; });

    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["goals"] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["reports", "goals-progress"] });
    expect(reads.get(goalPath)).toBe(1);
    expect(reads.get(reportPath)).toBe(1);
    expect(client.getQueryData(goalKeys.detail(goalId))).toBeUndefined();
    expect(replacement.getQueryData(goalKeys.detail(goalId))).toEqual(replacementGoal);
    expect(replacement.getQueryData(reportKey)).toEqual(replacementReport);
  } finally {
    release.resolve();
  }
});
