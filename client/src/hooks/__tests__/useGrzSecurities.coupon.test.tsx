import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountKeys } from "@/hooks/useAccounts";
import { investmentKeys } from "@/hooks/investments/keys";
import { reportKeys } from "@/hooks/use-reports";
import { transactionKeys, useTransactions } from "@/hooks/useTransactions";
import type { Transaction } from "@/lib/api";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { grzKeys, useMarkGrzPaymentPaid, type GrzBondPayment } from "../useGrzSecurities";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

const identity = { subject: "11111111-1111-4111-8111-111111111111", household: "22222222-2222-4222-8222-222222222222" };
const input = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", accountId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
const paymentUrl = `/api/grz/payments/${input.id}/pay`;
const money = (amount: string) => ({ amount, currency: "ZMW" });
const paid: GrzBondPayment & { incomeTransactionId: string } = {
  id: input.id, paymentType: "coupon", status: "paid", paymentDate: "2026-05-11", actualPaymentDate: "2026-05-12",
  grossAmount: money("100.00"), withholdingTax: money("15.00"), netAmount: money("85.00"),
  incomeTransactionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const envelope = (data: unknown) => Response.json({ success: true, data });
const csrfToken = "test-grz-coupon-token";
const postRequest = { url: paymentUrl, credentials: "include", csrf: csrfToken, ...identity, body: { accountId: input.accountId } };

type LedgerRead = { url: string; credentials?: RequestCredentials; subject: string | null; household: string | null };

const affected = [grzKeys.bonds(), accountKeys.list(), accountKeys.summary(), transactionKeys.list(),
  investmentKeys.transactions(), [...reportKeys.all, "income"], [...reportKeys.all, "cashflow"],
  [...reportKeys.all, "netWorth"]] as const;
const unrelated = [grzKeys.tbills(), [...reportKeys.all, "exports"]] as const;
let client: QueryClient | undefined;

beforeEach(() => {
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(identity));
  toast.mockReset();
});

afterEach(() => {
  cleanup();
  client?.clear();
  client = undefined;
  retireOperationLifetime();
  clearCsrfToken();
  vi.unstubAllGlobals();
});

function setup(response: () => Response | Promise<Response>, readTransactions?: (request: LedgerRead) => Promise<Response>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client = queryClient;
  [...affected, ...unrelated].forEach(key => queryClient.setQueryData(key, { seeded: true }));
  const post = vi.fn(async (_request: typeof postRequest) => response());
  vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request);
    if (url === "/api/csrf-token" && (init?.method ?? "GET") === "GET") return Response.json({ csrfToken });
    if (readTransactions && url.startsWith("/api/transactions?") && (init?.method ?? "GET") === "GET") {
      const headers = new Headers(init?.headers);
      return readTransactions({ url, credentials: init?.credentials, subject: headers.get("x-capital-subject"),
        household: headers.get("x-capital-household") });
    }
    if (url !== paymentUrl || init?.method !== "POST") throw new Error(`Unexpected coupon request ${url}`);
    const headers = new Headers(init.headers);
    return post({ url, credentials: init.credentials ?? "", csrf: headers.get("x-csrf-token") ?? "",
      subject: headers.get("x-capital-subject") ?? "", household: headers.get("x-capital-household") ?? "",
      body: JSON.parse(String(init.body)) });
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { ...renderHook(() => useMarkGrzPaymentPaid(), { wrapper }), queryClient, post, wrapper };
}

function expectRelevantRecheck(queryClient: QueryClient) {
  affected.forEach(key => expect(queryClient.getQueryState(key)?.isInvalidated, key.join("/")).toBe(true));
  unrelated.forEach(key => expect(queryClient.getQueryState(key)?.isInvalidated, key.join("/")).toBe(false));
}

it.each([
  { kind: "registered withholding", payment: paid },
  { kind: "legacy net-only recovery", payment: { ...paid, withholdingTax: null } },
])("accepts the matching paid coupon for $kind and refreshes affected readers", async ({ payment }) => {
  const { result, queryClient, post } = setup(() => envelope(payment));
  await act(async () => { await expect(result.current.mutateAsync(input)).resolves.toEqual(payment); });
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Payment Recorded" }));
  expectRelevantRecheck(queryClient);
  expect(post.mock.calls).toEqual([[postRequest]]);
});

it.each([
  { kind: "missing body data", reply: { success: true } },
  { kind: "false success marker", reply: { success: false, data: paid } },
  { kind: "different payment", reply: { success: true, data: { ...paid, id: "different-payment" } } },
  { kind: "unpaid coupon", reply: { success: true, data: { ...paid, status: "scheduled" } } },
  { kind: "missing receipt date", reply: { success: true, data: { ...paid, actualPaymentDate: null } } },
  { kind: "non-ZMW net", reply: { success: true, data: { ...paid, netAmount: { amount: "85.00", currency: "USD" } } } },
  { kind: "contradictory ZMW totals", reply: { success: true, data: { ...paid, netAmount: money("85.01") } } },
  { kind: "zero net despite matching ZMW totals", reply: { success: true,
    data: { ...paid, withholdingTax: money("100.00"), netAmount: money("0.00") } } },
  { kind: "negative legacy net", reply: { success: true,
    data: { ...paid, withholdingTax: null, netAmount: money("-0.01") } } },
])("rechecks affected readers without recording success for a 200 with $kind", async ({ reply }) => {
  const { result, queryClient, post } = setup(() => Response.json(reply));
  await act(async () => { await expect(result.current.mutateAsync(input)).rejects.toThrow(); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Payment Recorded" }));
  expectRelevantRecheck(queryClient);
  expect(post.mock.calls).toEqual([[postRequest]]);
});

it("rechecks bond, ledger, and reports when the payment update may fail after cash commits", async () => {
  const { result, post, queryClient } = setup(() => Response.json({ success: false, error: {
    code: "INTERNAL_ERROR", message: "Synthetic late schedule failure",
  } }, { status: 500 }));
  await act(async () => { await expect(result.current.mutateAsync(input)).rejects.toThrow(); });
  expectRelevantRecheck(queryClient);
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Payment Recorded" }));
  expect(post.mock.calls).toEqual([[postRequest]]);
});

it("replaces the first active Transactions read at settlement and ignores its older late response", async () => {
  const filters = { accountId: input.accountId };
  const key = transactionKeys.list(filters);
  const income: Transaction = {
    id: paid.incomeTransactionId, type: "income", name: "GRZ Coupon: Synthetic holding", date: "2026-05-12",
    householdId: identity.household, accountId: input.accountId, amount: paid.netAmount, currency: "ZMW",
    isPending: false, isRecurring: false, isPrivate: false, isExcludedFromReports: false, isExcludedFromBudget: false,
    createdAt: "2026-05-12T12:00:00Z", updatedAt: "2026-05-12T12:00:00Z",
  };
  const transactions = (data: Transaction[]) => Response.json({ success: true, data, pagination: {
    limit: 50, offset: 0, count: data.length, totalCount: data.length,
    total: data.length, page: 1, pageSize: 50, hasNext: false, hasPrev: false,
  } });
  const oldReply = Promise.withResolvers<Response>();
  const stale = transactions([]);
  const readStale = vi.spyOn(stale, "json");
  const reads = vi.fn(async (_request: LedgerRead) => transactions([income])).mockReturnValueOnce(oldReply.promise);
  const { result, queryClient, post, wrapper } = setup(() => envelope(paid), reads);
  const { result: ledger } = renderHook(() => useTransactions(filters), { wrapper });
  try {
    await waitFor(() => expect(reads).toHaveBeenCalledOnce());
    expect(queryClient.getQueryState(key)).toMatchObject({ data: undefined, fetchStatus: "fetching" });

    const { finished } = await act(async () => ({
      finished: result.current.mutateAsync(input).then(value => ({ value }), (error: unknown) => ({ error })),
    }));
    await waitFor(() => expect(ledger.current.data?.transactions).toEqual([income]));
    expect(await finished).toEqual({ value: paid });
    const expectedRead = { url: `/api/transactions?accountId=${input.accountId}`, credentials: "include", ...identity };
    expect(reads.mock.calls).toEqual([[expectedRead], [expectedRead]]);
    const accepted = queryClient.getQueryState(key);

    await act(async () => { oldReply.resolve(stale); });
    await waitFor(() => expect(readStale).toHaveBeenCalledOnce());
    expect(ledger.current.data?.transactions).toEqual([income]);
    expect(queryClient.getQueryState(key)).toMatchObject({
      data: accepted?.data, dataUpdateCount: accepted?.dataUpdateCount, isInvalidated: false, fetchStatus: "idle",
    });
    expect(post.mock.calls).toEqual([[postRequest]]);
  } finally {
    oldReply.resolve(stale);
  }
});

it("does not toast or invalidate for an earlier session's late coupon response", async () => {
  const reply = Promise.withResolvers<Response>();
  const requestStarted = Promise.withResolvers<void>();
  const { result, queryClient, post } = setup(() => {
    requestStarted.resolve();
    return reply.promise;
  });
  await act(async () => {
    const settlement = result.current.mutateAsync(input).catch((error: unknown) => error);
    await requestStarted.promise;
    retireOperationLifetime();
    activateOperationLifetime(createOperationLifetime({ ...identity, subject: "another-viewer" }));
    reply.resolve(envelope(paid));
    expect(await settlement).toBeInstanceOf(Error);
  });
  expect(toast).not.toHaveBeenCalled();
  affected.forEach(key => expect(queryClient.getQueryState(key)?.isInvalidated, key.join("/")).toBe(false));
  expect(post.mock.calls).toEqual([[postRequest]]);
});
