/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CreateTransactionInput, UpdateTransactionInput } from "@/lib/api";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient, retireDataClient } from "@/lib/queryClient";
import { useAccount } from "../useAccounts";
import { useBudgetProgress } from "../useBudgets";
import { useGoal } from "../useGoals";
import { useReportsGoalsProgress, useReportsNetWorth } from "../use-reports";
import { transactionKeys, useCreateTransaction, useInfiniteTransactions, useTransaction, useUpdateTransaction } from "../useTransactions";

const { transactionToast } = vi.hoisted(() => ({ transactionToast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: transactionToast }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  USE_MOCK_DATA: false,
}));

const accountId = "write-refresh-account";
const transactionId = "write-refresh-transaction";
const transactionPath = `/api/transactions/${transactionId}`;
const goalId = "write-refresh-goal";
const goalPath = `/api/goals/${goalId}`;
const goalReportPath = "/api/reports/goals/progress";
const period = { from: "2025-08-01", to: "2025-08-31" };
const actor = "write-refresh-actor";
const household = "write-refresh-household";
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const originalVersion = "2025-08-10T09:00:00.000Z";
const confirmedVersion = "2025-08-10T09:01:00.000Z";
const newName = "Updated market purchase";
const createData: CreateTransactionInput = {
  accountId, name: newName, amount: zmw("35.00"), type: "expense",
  date: "2025-08-10", idempotencyKey: "00000000-0000-4000-8000-000000000041",
};
const updateData: UpdateTransactionInput = { name: newName, date: "2025-08-10", updatedAt: originalVersion };
const ok = (data: unknown) => Response.json({ success: true, data });
const clients: ReturnType<typeof createDataQueryClient>[] = [];
type WriteKind = "create" | "edit";
type AmountEdit = { submitted: string; receipt: unknown };

function mountWrite(kind: WriteKind, {
  holdFirstReads = false, holdReply = false, acknowledge = false, incompleteReply = false,
  feedback = "hook", amountEdit,
}: { holdFirstReads?: boolean; holdReply?: boolean; acknowledge?: boolean; incompleteReply?: boolean;
  feedback?: "hook" | "caller"; amountEdit?: AmountEdit } = {}) {
  activateOperationLifetime(createOperationLifetime({ subject: actor, household }));
  // Leave the client unbound to exercise the hooks' own lifetime checks,
  // independent of the production client's retirement wrapper.
  const client = createDataQueryClient();
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({
    queries: { ...defaults.queries, refetchOnWindowFocus: false, refetchOnReconnect: false },
    mutations: { retry: 1, retryDelay: 0 },
  });
  clients.push(client);
  const oldGoal = Promise.withResolvers<Response>();
  const oldReport = Promise.withResolvers<Response>();
  const releaseReply = Promise.withResolvers<void>();
  const reads = new Map<string, number>();
  const readCount = (path: string) => reads.get(path) ?? 0;
  const write = vi.fn();
  let committed = false;
  const savedAmount = amountEdit ? "40.00" : "35.00";
  const savedBalance = amountEdit ? "460.00" : "465.00";
  const editData = amountEdit ? { amount: zmw(amountEdit.submitted), updatedAt: originalVersion } : updateData;

  const transaction = (current: boolean) => ({
    id: transactionId, accountId, name: current && !amountEdit ? newName : "Original purchase",
    updatedAt: current ? confirmedVersion : originalVersion, amount: zmw(current ? savedAmount : "25.00"),
  });
  const goal = (current: boolean) => ({
    id: goalId, currency: "ZMW", progressAvailability: "available",
    currentAmount: zmw(current ? savedAmount : "25.00"), targetAmount: zmw("100.00"),
  });
  const report = (current: boolean) => ({ goals: [goal(current)] });
  const releaseFirstReads = () => {
    oldGoal.resolve(ok(goal(false)));
    oldReport.resolve(ok(report(false)));
  };

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname === "/api/csrf-token") return Response.json({ csrfToken: "write-refresh-csrf" });
    if (init?.method === "POST" || init?.method === "PUT") {
      const headers = new Headers(init.headers);
      expect(headers.get("x-capital-subject")).toBe(actor);
      expect(headers.get("x-capital-household")).toBe(household);
      expect(headers.get("x-csrf-token")).toBe("write-refresh-csrf");
      write(init.method, pathname, JSON.parse(String(init.body)));
      if (committed) {
        if (kind === "create") return Response.json({ success: true, data: transaction(true), isDuplicate: true });
        return Response.json({ success: false, error: { code: "CONFLICT", message: "Changed" } }, { status: 409 });
      }
      committed = true;
      if (holdReply) await releaseReply.promise;
      if (amountEdit) return ok({ ...transaction(true), amount: amountEdit.receipt });
      if (acknowledge) return ok(transaction(true));
      if (incompleteReply) return ok(kind === "create" ? {} : { ...transaction(true), id: "unrelated-row" });
      if (kind === "create") {
        return Response.json({ success: false, error: { code: "NOT_FOUND", message: "Projection unavailable" } }, { status: 404 });
      }
      return new Response("{", { status: 200, headers: { "Content-Type": "application/json" } });
    }

    reads.set(pathname, readCount(pathname) + 1);
    if (pathname === goalPath) return holdFirstReads && readCount(pathname) === 1 ? oldGoal.promise : ok(goal(committed));
    if (pathname === goalReportPath) return holdFirstReads && readCount(pathname) === 1 ? oldReport.promise : ok(report(committed));
    if (pathname === transactionPath) return ok(transaction(committed));
    if (pathname === `/api/accounts/${accountId}`) return ok({ id: accountId, balance: zmw(committed ? savedBalance : "475.00") });
    if (pathname === "/api/budgets/progress") return ok([{ id: "budget", spent: zmw(committed ? savedAmount : "25.00") }]);
    if (pathname === "/api/reports/net-worth") return ok({ latest: { netWorth: zmw(committed ? savedBalance : "475.00") } });
    if (pathname === "/api/transactions") {
      const rows = committed || kind === "edit" ? [transaction(committed)] : [];
      return Response.json({
        success: true, data: rows, pagination: { offset: 0, pageSize: 50, totalCount: rows.length },
      });
    }
    throw new Error(`Unexpected write-readback request: ${pathname}`);
  });

  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => ({
    create: useCreateTransaction({ feedback }), edit: useUpdateTransaction(),
    detail: useTransaction(amountEdit ? transactionId : ""),
    feed: useInfiniteTransactions(), account: useAccount(accountId), budget: useBudgetProgress(2025, 8),
    goal: useGoal(goalId), report: useReportsGoalsProgress(), netWorth: useReportsNetWorth(period),
  }), { wrapper });
  const submit = () => kind === "create"
    ? result.current.create.mutateAsync(createData)
    : result.current.edit.mutateAsync({ id: transactionId, data: editData });
  return { result, client, write, submit, readCount, releaseReply, releaseFirstReads };
}

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  for (const client of clients.splice(0)) retireDataClient(client);
  clearCsrfToken();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  transactionToast.mockClear();
});

it.each(["create", "edit"] as const)("reads back an ambiguous committed %s before any repeat write", async (kind) => {
  const { result, submit, write, readCount, releaseFirstReads } = mountWrite(kind, { holdFirstReads: true });
  try {
    await waitFor(() => {
      expect(result.current.account.data?.balance).toEqual(zmw("475.00"));
      expect(result.current.budget.data?.[0].spent).toEqual(zmw("25.00"));
      expect(result.current.netWorth.data?.latest.netWorth).toEqual(zmw("475.00"));
      expect(result.current.feed.data?.pages[0].transactions[0]?.name).toBe(kind === "create" ? undefined : "Original purchase");
      expect(readCount(goalPath)).toBe(1);
      expect(readCount(goalReportPath)).toBe(1);
    });
    expect(result.current.goal.data).toBeUndefined();
    expect(result.current.report.data).toBeUndefined();

    await act(async () => {
      if (kind === "create") await expect(submit()).rejects.toMatchObject({ status: 404 });
      else await expect(submit()).rejects.toBeInstanceOf(SyntaxError);
    });
    await waitFor(() => {
      expect(result.current.feed.data?.pages[0].transactions[0]?.name).toBe(newName);
      expect(result.current.account.data?.balance).toEqual(zmw("465.00"));
      expect(result.current.budget.data?.[0].spent).toEqual(zmw("35.00"));
      expect(result.current.netWorth.data?.latest.netWorth).toEqual(zmw("465.00"));
      expect(result.current.goal.data?.currentAmount).toBe("35.00");
      expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("35.00"));
    });
    await act(async () => releaseFirstReads());
    expect(readCount(goalPath)).toBe(2);
    expect(readCount(goalReportPath)).toBe(2);
    expect(result.current.goal.data?.currentAmount).toBe("35.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("35.00"));
    expect(write).toHaveBeenCalledExactlyOnceWith(...(kind === "create"
      ? ["POST", "/api/transactions", createData]
      : ["PUT", `/api/transactions/${transactionId}`, updateData]));

    // A deliberate exact replay still uses the same request. A changed edit version
    // cannot be inferred from the cache readback or the failure response.
    await act(async () => {
      if (kind === "create") await expect(submit()).resolves.toMatchObject({ isDuplicate: true });
      else await expect(submit()).rejects.toMatchObject({ status: 409 });
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(transactionToast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: kind === "create" ? "Duplicate detected" : "Conflict",
    }));
  } finally {
    releaseFirstReads();
  }
});

it.each(["create", "edit"] as const)("reconciles a %s with a parsed reply that cannot confirm its transaction", async (kind) => {
  const { client, result, submit, write } = mountWrite(kind, { incompleteReply: true, feedback: "caller" });
  await waitFor(() => expect(result.current.feed.isSuccess).toBe(true));
  await act(async () => {
    await expect(submit()).rejects.toThrow("The saved transaction could not be confirmed.");
  });
  await waitFor(() => expect(result.current.feed.data?.pages[0].transactions[0]?.name).toBe(newName));
  expect(client.getQueryData(transactionKeys.detail("unrelated-row"))).toBeUndefined();
  expect(transactionToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Transaction created" }));
  expect(transactionToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Transaction updated" }));
  if (kind === "create") expect(transactionToast).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledOnce();
});

it.each([
  { reason: "the old amount", receipt: zmw("25.00") },
  { reason: "the wrong currency", receipt: { amount: "40.00", currency: "USD" } },
  { reason: "no amount", receipt: undefined },
  { reason: "a number instead of text", receipt: { amount: 40, currency: "ZMW" } },
  { reason: "a hexadecimal amount", receipt: { amount: "0x28", currency: "ZMW" } },
])("rechecks a committed amount edit when the same-id receipt contains $reason", async ({ receipt }) => {
  const { result, submit, write, readCount } = mountWrite("edit", { amountEdit: { submitted: "40.00", receipt } });
  await waitFor(() => {
    expect(result.current.detail.data).toMatchObject({ id: transactionId, amount: zmw("25.00"), updatedAt: originalVersion });
    expect(result.current.feed.data?.pages[0].transactions[0]?.amount).toEqual(zmw("25.00"));
    expect(result.current.account.data?.balance).toEqual(zmw("475.00"));
    expect(result.current.budget.data?.[0].spent).toEqual(zmw("25.00"));
    expect(result.current.goal.data?.currentAmount).toBe("25.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("25.00"));
    expect(result.current.netWorth.data?.latest.netWorth).toEqual(zmw("475.00"));
  });
  const priorDetailReads = readCount(transactionPath);

  await act(async () => {
    const confirmed = await submit().then(() => true, () => false);
    expect.soft(confirmed).toBe(false);
  });

  expect.soft(transactionToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Transaction updated" }));
  // The write may have committed. The independent GETs establish the current amounts.
  await waitFor(() => {
    expect(readCount(transactionPath)).toBeGreaterThan(priorDetailReads);
    expect(result.current.detail.data).toMatchObject({ id: transactionId, amount: zmw("40.00"), updatedAt: confirmedVersion });
    expect(result.current.feed.data?.pages[0].transactions[0]?.amount).toEqual(zmw("40.00"));
    expect(result.current.account.data?.balance).toEqual(zmw("460.00"));
    expect(result.current.budget.data?.[0].spent).toEqual(zmw("40.00"));
    expect(result.current.goal.data?.currentAmount).toBe("40.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("40.00"));
    expect(result.current.netWorth.data?.latest.netWorth).toEqual(zmw("460.00"));
  });
  expect(write).toHaveBeenCalledExactlyOnceWith("PUT", transactionPath, { amount: zmw("40.00"), updatedAt: originalVersion });
  expect(transactionToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Transaction updated" }));
});

it.each(["40.00", "40"])("accepts a ZMW 40.00 receipt for the requested ZMW %s", async (submitted) => {
  const { result, submit, write } = mountWrite("edit", { amountEdit: { submitted, receipt: zmw("40.00") } });
  await waitFor(() => {
    expect(result.current.detail.data?.amount).toEqual(zmw("25.00"));
    expect(result.current.goal.data?.currentAmount).toBe("25.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("25.00"));
  });
  await act(async () => {
    await expect(submit()).resolves.toMatchObject({ id: transactionId, amount: zmw("40.00"), updatedAt: confirmedVersion });
  });
  await waitFor(() => {
    expect(result.current.feed.data?.pages[0].transactions[0]?.amount).toEqual(zmw("40.00"));
    expect(result.current.goal.data?.currentAmount).toBe("40.00");
    expect(result.current.report.data?.goals[0]?.currentAmount).toEqual(zmw("40.00"));
  });
  expect(write).toHaveBeenCalledExactlyOnceWith("PUT", transactionPath, { amount: zmw(submitted), updatedAt: originalVersion });
  expect(transactionToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Transaction updated" }));
});

it.each(["create", "edit"] as const)("keeps the acknowledged %s receipt and mounted feed behavior", async (kind) => {
  const { client, result, submit, write } = mountWrite(kind, { acknowledge: true });
  await waitFor(() => expect(result.current.feed.isSuccess).toBe(true));
  await act(async () => {
    const receipt = { id: transactionId, name: newName, updatedAt: confirmedVersion };
    if (kind === "create") await expect(submit()).resolves.toMatchObject({ isDuplicate: false, transaction: receipt });
    else await expect(submit()).resolves.toMatchObject(receipt);
  });
  await waitFor(() => expect(result.current.feed.data?.pages[0].transactions[0]?.name).toBe(newName));
  if (kind === "edit") {
    expect(client.getQueryData(transactionKeys.detail(transactionId))).toMatchObject({ updatedAt: confirmedVersion });
  }
  expect(write).toHaveBeenCalledOnce();
  expect(transactionToast).toHaveBeenLastCalledWith(expect.objectContaining({
    title: kind === "create" ? "Transaction created" : "Transaction updated",
  }));
});

it.each(["create", "edit"] as const)("drops the late %s callback after the originating session retires", async (kind) => {
  const { client, submit, write, releaseReply } = mountWrite(kind, { holdReply: true });
  const cancel = vi.spyOn(client, "cancelQueries");
  const invalidate = vi.spyOn(client, "invalidateQueries");
  try {
    let pending!: ReturnType<typeof submit>;
    await act(async () => {
      pending = submit();
      void pending.catch(() => {});
    });
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    activateOperationLifetime(createOperationLifetime({ subject: actor, household }));
    await act(async () => {
      releaseReply.resolve();
      await expect(pending).rejects.toMatchObject({ name: "StaleOperationError" });
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(transactionToast).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
  } finally {
    releaseReply.resolve();
  }
});

it("rechecks the initiating session after canceling reads for an ambiguous settlement", async () => {
  const { client, submit, write } = mountWrite("edit");
  const releaseCancel = Promise.withResolvers<void>();
  const canceled = client.cancelQueries.bind(client);
  const cancel = vi.spyOn(client, "cancelQueries").mockImplementation(async (filters, options) => {
    await canceled(filters, options);
    await releaseCancel.promise;
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  try {
    await act(async () => { await expect(submit()).rejects.toBeInstanceOf(SyntaxError); });
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ queryKey: ["goals"] }));
    activateOperationLifetime(createOperationLifetime({ subject: actor, household }));
    await act(async () => releaseCancel.resolve());
    expect(invalidate).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
  } finally {
    releaseCancel.resolve();
  }
});
