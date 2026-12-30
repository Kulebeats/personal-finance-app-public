/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";
import { createDataQueryClient } from "@/lib/queryClient";
import { receiptKeys, useDeleteReceipt, useReceipt, useReceipts, useRetryMatch } from "../useReceipts";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const RECEIPT_ID = "37b54280-9fe3-424e-b44b-000000000001";
const OTHER_ID = "37b54280-9fe3-424e-b44b-000000000002";
const ACTOR = { subject: "37b54280-9fe3-424e-b44b-000000000003", household: "37b54280-9fe3-424e-b44b-000000000004" };
const DETAIL = `/api/receipts/${RECEIPT_ID}`;
const LIST = "/api/receipts";
const miss = { success: true, data: { matched: false, transactionId: null } };
const matched = { success: true, data: { matched: true, transactionId: OTHER_ID } };
const deleted = { success: true, data: { deleted: true, id: RECEIPT_ID } };

const retryAction = {
  name: "retry matching", useMutation: useRetryMatch, method: "POST", path: `${DETAIL}/retry-match`, ack: miss,
  uncertain: "The matching result could not be confirmed.",
} as const;
const deleteAction = {
  name: "delete", useMutation: useDeleteReceipt, method: "DELETE", path: DETAIL, ack: deleted,
  uncertain: "The receipt deletion could not be confirmed.",
} as const;
const actions = [retryAction, deleteAction];
type Action = (typeof actions)[number];
type Write = { path: string; method: string; body: RequestInit["body"]; headers: Headers };
type Reply = () => Response | Promise<Response>;
const linkReads = [["transactions", "detail", OTHER_ID], ["tags", "list"], ["reports", "spending", "breakdown"]] as const;
const unaffectedReads = [receiptKeys.detail(OTHER_ID), ["reports", "exports"]] as const;

let client: QueryClient | undefined;
beforeEach(() => {
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(ACTOR));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  clearCsrfToken();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function mount(action: Action, reply: Reply, receiptRemoved = () => false) {
  const queryClient = createDataQueryClient();
  queryClient.setDefaultOptions({
    ...queryClient.getDefaultOptions(),
    queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false },
    mutations: { retry: 1, retryDelay: 0 },
  });
  client = queryClient;
  for (const key of [...linkReads, ...unaffectedReads]) queryClient.setQueryData(key, { prior: true });
  const reads: string[] = [];
  const writes: Write[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (path === "/api/csrf-token") return Response.json({ csrfToken: "fixture-csrf" });
      reads.push(path);
      if (path === DETAIL) return receiptRemoved()
        ? Response.json({ success: false, error: { code: "NOT_FOUND", message: "Receipt not found" } }, { status: 404 })
        : Response.json({ success: true, data: { id: RECEIPT_ID } });
      if (path === LIST) {
        const data = receiptRemoved() ? [] : [{ id: RECEIPT_ID }];
        return Response.json({ success: true, data, pagination: { total: data.length, limit: 50, offset: 0 } });
      }
    } else {
      writes.push({ path, method, body: init?.body, headers: new Headers(init?.headers) });
      if (path === action.path && method === action.method) return reply();
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  }));
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => ({
    detail: useReceipt(RECEIPT_ID), list: useReceipts({ limit: 50 }), mutation: action.useMutation(),
  }), { wrapper });
  await waitFor(() => {
    expect(result.current.detail.isSuccess).toBe(true);
    expect(result.current.list.isSuccess).toBe(true);
  });
  return { result, reads, writes, queryClient };
}

function expectOneSignedWrite(writes: Write[], action: Action) {
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ path: action.path, method: action.method });
  expect(writes[0].body).toBeUndefined();
  expect(writes[0].headers.get("x-csrf-token")).toBe("fixture-csrf");
  expect(writes[0].headers.get("x-capital-subject")).toBe(ACTOR.subject);
  expect(writes[0].headers.get("x-capital-household")).toBe(ACTOR.household);
}

async function expectBothReadsRefreshed(reads: string[]) {
  await waitFor(() => expect([...reads].sort()).toEqual([LIST, LIST, DETAIL, DETAIL]));
}

function expectLinkReads(queryClient: QueryClient, invalidated: boolean) {
  for (const key of linkReads) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(invalidated);
  for (const key of unaffectedReads) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
}

it.each([
  ["unlinked", miss, "This attempt did not match the receipt."],
  ["linked", matched, "Receipt matched to transaction"],
] as const)("refreshes the active list and detail after a confirmed %s retry", async (outcome, ack, copy) => {
  const { result, reads, writes, queryClient } = await mount(retryAction, () => Response.json(ack));
  const onSuccess = vi.fn();
  act(() => { void result.current.mutation.mutateAsync(RECEIPT_ID, { onSuccess }); });
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(onSuccess.mock.calls[0][0]).toEqual(ack);
  if (outcome === "unlinked") {
    expect(toast.info).toHaveBeenCalledWith(copy);
    expect(toast.success).not.toHaveBeenCalled();
  } else {
    expect(toast.success).toHaveBeenCalledWith(copy);
    expect(toast.info).not.toHaveBeenCalled();
  }
  expect(toast.error).not.toHaveBeenCalled();
  await expectBothReadsRefreshed(reads);
  expectLinkReads(queryClient, outcome === "linked");
  expectOneSignedWrite(writes, retryAction);
});

it("refreshes the list and withdraws cached detail without rereading a confirmed deletion", async () => {
  let removed = false;
  const { result, reads, writes, queryClient } = await mount(deleteAction, () => {
    removed = true;
    return Response.json(deleted);
  }, () => removed);
  expect(result.current.list.data?.data).toEqual([{ id: RECEIPT_ID }]);
  const onSuccess = vi.fn();
  await act(async () => {
    await expect(result.current.mutation.mutateAsync(RECEIPT_ID, { onSuccess })).resolves.toEqual(deleted);
  });
  expect(onSuccess).toHaveBeenCalledOnce();
  await waitFor(() => expect(result.current.list.data?.data).toEqual([]));
  const cached = queryClient.getQueryState(receiptKeys.detail(RECEIPT_ID));
  expect(!cached || cached.isInvalidated).toBe(true);
  expect([...reads].sort()).toEqual([LIST, LIST, DETAIL]);
  expect(toast.success).toHaveBeenCalledWith("Receipt deleted");
  expect(toast.error).not.toHaveBeenCalled();
  expectLinkReads(queryClient, false);
  expectOneSignedWrite(writes, deleteAction);
});

it.each([
  ["missing match result", retryAction, () => Response.json({ success: true, data: {} })],
  ["missing unlinked null", retryAction, () => Response.json({ success: true, data: { matched: false } })],
  ["transaction ID on an unlinked attempt", retryAction, () => Response.json({ ...miss, data: { matched: false, transactionId: OTHER_ID } })],
  ["malformed matched ID", retryAction, () => Response.json({ ...matched, data: { matched: true, transactionId: "not-a-uuid" } })],
  ["unexpected receipt ID in a retry reply", retryAction, () => Response.json({ ...miss, data: { ...miss.data, receiptId: RECEIPT_ID } })],
  ["delete of another receipt", deleteAction, () => Response.json({ ...deleted, data: { deleted: true, id: OTHER_ID } })],
  ["false deleted flag", deleteAction, () => Response.json({ ...deleted, data: { deleted: false, id: RECEIPT_ID } })],
  ["false success envelope", deleteAction, () => Response.json({ ...deleted, success: false })],
  ["invalid JSON", retryAction, () => new Response("invalid JSON", { status: 200 })],
  ["empty response", deleteAction, () => new Response(null, { status: 204 })],
  ["lost retry acknowledgement", retryAction, () => Promise.reject(new TypeError("Synthetic response lost"))],
  ["lost delete acknowledgement", deleteAction, () => Promise.reject(new TypeError("Synthetic response lost"))],
  ["timeout", retryAction, () => new Response(null, { status: 408 })],
  ["gateway failure", deleteAction, () => new Response(null, { status: 503 })],
] as const)("treats %s as uncertain, refreshes reads and sends one write", async (_case, action, reply) => {
  const { result, reads, writes, queryClient } = await mount(action, reply);
  const onSuccess = vi.fn();
  await act(async () => {
    await expect(result.current.mutation.mutateAsync(RECEIPT_ID, { onSuccess })).rejects.toThrow(action.uncertain);
  });
  expect(onSuccess).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith(action.uncertain, expect.objectContaining({ description: expect.any(String) }));
  await expectBothReadsRefreshed(reads);
  expectLinkReads(queryClient, action === retryAction);
  expectOneSignedWrite(writes, action);
});

it.each(actions)("preserves a definitive $name refusal without treating it as success or uncertainty", async action => {
  const { result, reads, writes, queryClient } = await mount(action, () =>
    Response.json({ success: false, error: { code: "CONFLICT", message: "Already linked" } }, { status: 409 }));
  await act(async () => {
    await expect(result.current.mutation.mutateAsync(RECEIPT_ID)).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
  });
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledOnce();
  expect(vi.mocked(toast.error).mock.calls[0][0]).not.toBe(action.uncertain);
  expect([...reads].sort()).toEqual([LIST, DETAIL]);
  expectLinkReads(queryClient, false);
  expectOneSignedWrite(writes, action);
});

it.each(actions)("ignores a valid $name reply from a retired lifetime", async action => {
  const pending = Promise.withResolvers<Response>();
  const { result, reads, writes, queryClient } = await mount(action, () => pending.promise);
  const onSuccess = vi.fn(), onError = vi.fn();
  act(() => { result.current.mutation.mutateAsync(RECEIPT_ID, { onSuccess, onError }).catch(() => undefined); });
  await waitFor(() => expectOneSignedWrite(writes, action));
  activateOperationLifetime(createOperationLifetime({ ...ACTOR, household: OTHER_ID }));
  pending.resolve(Response.json(action.ack));
  await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(onError.mock.calls[0][0]).toBeInstanceOf(StaleOperationError);
  expect(onSuccess).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
  expect([...reads].sort()).toEqual([LIST, DETAIL]);
  expectLinkReads(queryClient, false);
  expectOneSignedWrite(writes, action);
});
