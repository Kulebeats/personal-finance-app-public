/**
 * @vitest-environment jsdom
 *
 * Receipt mutations must attach the x-csrf-token header — server/app.ts
 * enforces CSRF outside NODE_ENV=test, so a raw fetch without it 403s in any
 * real browser session. The upload path sends FormData and must NOT get a
 * JSON content-type (the browser sets multipart/form-data + boundary).
 */
import type { ReactNode } from "react";
import type { ReceiptDto } from "@shared/receipt-dto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, act, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";
import { useReportsExports, useReportsSpendingBreakdown } from "../use-reports";
import { useTags } from "../useTags";
import { useTransaction } from "../useTransactions";
import {
  receiptKeys,
  useReceipt,
  useReceipts,
  useUploadReceipt,
  useStoreOcrResults,
  useMatchReceipt,
  useCreateTransactionFromReceipt,
  useRetryMatch,
  useDeleteReceipt,
} from "../useReceipts";

vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const mockFetch = vi.fn();

const createWrapper = (queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
};

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status });

const headerOf = (init: RequestInit | undefined, name: string) =>
  (init?.headers as Record<string, string> | undefined)?.[name];

const matchTerms = { receiptId: "r-1", transactionId: "tx-1" };
const matchAck = { success: true, data: { matched: true, ...matchTerms } };
const affectedMatchReads = [
  receiptKeys.list('{"status":"pending"}'), receiptKeys.detail(matchTerms.receiptId),
  ["transactions", "list"], ["transactions", "detail", matchTerms.transactionId],
  ["tags", "list"], ["tags", "transaction", matchTerms.transactionId],
  ["reports", "spending", "breakdown"],
] as const;

function mountMatch() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: 1, retryDelay: 0 } } });
  for (const key of affectedMatchReads) client.setQueryData(key, { previous: true });
  return { client, ...renderHook(useMatchReceipt, { wrapper: createWrapper(client) }) };
}

function expectMatchReadsInvalidated(client: QueryClient, invalidated: boolean) {
  for (const key of affectedMatchReads) expect(client.getQueryState(key)?.isInvalidated).toBe(invalidated);
}

describe("useReceipts mutations", () => {
  beforeEach(() => {
    clearCsrfToken();
    // apiCall fetches a CSRF token (GET /api/csrf-token) before each mutating
    // request; serve it transparently so it never consumes per-test mocks.
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/csrf-token")) {
          return Promise.resolve(jsonResponse({ csrfToken: "test-csrf" }));
        }
        return mockFetch(input, init);
      }),
    );
  });

  afterEach(() => {
    retireOperationLifetime();
    vi.unstubAllGlobals();
    mockFetch.mockReset();
    vi.clearAllMocks();
  });

  describe("useUploadReceipt", () => {
    it("uploads FormData with x-csrf-token and no JSON content-type", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: { receiptId: "r-1", isDuplicate: false },
        }),
      );

      const { result } = renderHook(() => useUploadReceipt(), {
        wrapper: createWrapper(),
      });

      const file = new File(["img"], "receipt.jpg", { type: "image/jpeg" });
      await act(async () => {
        await result.current.mutateAsync({ file });
      });

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe("/api/receipts/upload");
      expect(init?.method).toBe("POST");
      expect(init?.body).toBeInstanceOf(FormData);
      expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
      expect(headerOf(init, "Content-Type")).toBeUndefined();
      expect(init?.credentials).toBe("include");
    });

    it("preserves the x-idempotency-key header", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: { receiptId: "r-1", isDuplicate: false },
        }),
      );

      const { result } = renderHook(() => useUploadReceipt(), {
        wrapper: createWrapper(),
      });

      const file = new File(["img"], "receipt.jpg", { type: "image/jpeg" });
      await act(async () => {
        await result.current.mutateAsync({ file, idempotencyKey: "idem-1" });
      });

      const [, init] = mockFetch.mock.calls[0];
      expect(headerOf(init, "x-idempotency-key")).toBe("idem-1");
      expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
    });

    it("keeps the friendly sign-in message on 401", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
          401,
        ),
      );

      const { result } = renderHook(() => useUploadReceipt(), {
        wrapper: createWrapper(),
      });

      const file = new File(["img"], "receipt.jpg", { type: "image/jpeg" });
      await expect(result.current.mutateAsync({ file })).rejects.toThrow(
        "Please sign in to upload receipts.",
      );
    });
  });

  it("useStoreOcrResults POSTs JSON with x-csrf-token", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }));

    const { result } = renderHook(() => useStoreOcrResults(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync({
        receiptId: "r-1",
        ocrData: { merchantName: "Shoprite", amount: "150.00" },
        confidence: 0.92,
        rawText: "SHOPRITE 150.00",
      });
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/receipts/r-1/ocr-results");
    expect(init?.method).toBe("POST");
    expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
    expect(headerOf(init, "Content-Type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toMatchObject({ allowAutomaticMatch: false });
  });

  it.each([
    { length: 10_000, retainText: true },
    { length: 10_001, retainText: false },
  ])("uses the full OCR text and consent only within the request limit ($length)", async ({ length, retainText }) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }));
    const { result } = renderHook(useStoreOcrResults, { wrapper: createWrapper() });
    const rawText = "x".repeat(length);

    await act(async () => {
      await result.current.mutateAsync({
        receiptId: "r-1",
        ocrData: { merchantName: "Shoprite", amount: "150.00", currency: "ZMW", rawText },
        confidence: 90,
        rawText,
        allowAutomaticMatch: true,
      });
    });

    const [, init] = mockFetch.mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      merchantName: "Shoprite", amount: "150.00", currency: "ZMW", confidence: 90,
      allowAutomaticMatch: retainText,
      ...(retainText ? { rawText } : {}),
    });
  });

  it("useMatchReceipt POSTs JSON with x-csrf-token", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(matchAck));

    const { client, result } = mountMatch();

    await act(async () => {
      await expect(result.current.mutateAsync(matchTerms)).resolves.toEqual(matchAck);
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/receipts/r-1/match");
    expect(init?.method).toBe("POST");
    expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
    expect(init?.body).toBe(JSON.stringify({ transactionId: "tx-1" }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledOnce();
    expectMatchReadsInvalidated(client, true);
  });

  it("keeps the modal success callback from running when a different purchase is acknowledged", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ...matchAck, data: { ...matchAck.data, transactionId: "other" } }));
    const { client, result } = mountMatch();
    const onSuccess = vi.fn(), onError = vi.fn();
    act(() => result.current.mutate(matchTerms, { onSuccess, onError }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expectMatchReadsInvalidated(client, true);
  });

  it.each([
    ["wrong receipt", () => jsonResponse({ ...matchAck, data: { ...matchAck.data, receiptId: "other" } })],
    ["false success", () => jsonResponse({ ...matchAck, success: false })],
    ["false match", () => jsonResponse({ ...matchAck, data: { ...matchAck.data, matched: false } })],
    ["empty data", () => jsonResponse({ success: true, data: {} })],
    ["empty 204", () => new Response(null, { status: 204 })],
    ["unreadable JSON", () => new Response("<html>", { status: 200 })],
  ] as const)("rejects the transaction follow-up for a %s acknowledgement without retrying", async (_case, reply) => {
    mockFetch.mockResolvedValueOnce(reply());
    const { client, result } = mountMatch();
    await act(async () => {
      await expect(result.current.mutateAsync(matchTerms)).rejects.toThrow("The receipt link could not be confirmed.");
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("The receipt link could not be confirmed.", {
      description: "Check the receipt and transaction before trying again.",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expectMatchReadsInvalidated(client, true);
  });

  it.each([
    ["408 timeout", () => jsonResponse({ success: false, error: { message: "Request timeout" } }, 408)],
    ["500 server error", () => jsonResponse({ success: false, error: { message: "Internal server error" } }, 500)],
    ["non-JSON 504 gateway timeout", () => new Response("<html>Gateway Timeout</html>", { status: 504 })],
  ] as const)("treats a dispatched %s as unconfirmed without retrying", async (_case, reply) => {
    mockFetch.mockResolvedValueOnce(reply());
    const { client, result } = mountMatch();
    const onSuccess = vi.fn();
    await act(async () => {
      await expect(result.current.mutateAsync(matchTerms, { onSuccess })).rejects.toThrow("The receipt link could not be confirmed.");
    });
    expect(onSuccess).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("The receipt link could not be confirmed.", {
      description: "Check the receipt and transaction before trying again.",
    });
    expect(mockFetch).toHaveBeenCalledExactlyOnceWith("/api/receipts/r-1/match", expect.objectContaining({ method: "POST" }));
    expectMatchReadsInvalidated(client, true);
  });

  it.each([
    { label: "confirmed match", confirmed: true, reply: () => jsonResponse(matchAck) },
    { label: "gateway timeout after the link", confirmed: false, reply: () => new Response("Gateway Timeout", { status: 504 }) },
  ])("replaces active first reads after a $label", async ({ confirmed, reply }) => {
    const receiptPath = `/api/receipts/${matchTerms.receiptId}`;
    const transactionPath = `/api/transactions/${matchTerms.transactionId}`;
    const matchPath = `${receiptPath}/match`;
    const exportPath = "/api/reports/exports";
    const period = { from: "2026-11-01", to: "2026-11-30", groupBy: "merchant" } as const;
    const beforeReceipt: ReceiptDto = {
      id: matchTerms.receiptId, originalFilename: "receipt.png", mimeType: "image/png", size: 2048,
      ocrStatus: "completed", ocrData: null, ocrConfidence: null, ocrProcessedAt: null,
      matchStatus: "pending", matchedTransactionId: null, imageUrl: `${receiptPath}/ocr-image`, thumbnailUrl: null,
      createdAt: "2026-11-25T08:00:00.000Z", updatedAt: "2026-11-25T08:00:00.000Z",
    };
    const linkedReceipt = { ...beforeReceipt, matchStatus: "matched", matchedTransactionId: matchTerms.transactionId };
    const oldPurchase = { id: matchTerms.transactionId, name: "Card purchase" };
    const linkedPurchase = { ...oldPurchase, name: "Raven Market" };
    const linkedTags = [{ id: "receipt-import", name: "Receipt Import" }];
    const total = { amount: "45.50", currency: "ZMW" };
    const spending = (label: string) => ({
      range: { from: period.from, to: period.to, baseCurrency: "ZMW" }, groupBy: period.groupBy, total,
      items: [{ id: "merchant", label, value: total, percent: 100, entityType: "merchant", entityId: "merchant" }],
    });
    const reads = new Map<string, { before: unknown; after: unknown }>([
      [receiptPath, { before: beforeReceipt, after: linkedReceipt }],
      ["/api/receipts", { before: [beforeReceipt], after: [] }],
      [transactionPath, { before: oldPurchase, after: linkedPurchase }],
      ["/api/tags", { before: [], after: linkedTags }],
      ["/api/reports/spending/breakdown", { before: spending("Unknown merchant"), after: spending("Raven Market") }],
    ]);
    const respondToRead = (path: string, data: unknown) => jsonResponse({
      success: true, data,
      ...(path === "/api/receipts" && Array.isArray(data) ? { pagination: { total: data.length, limit: 50, offset: 0 } } : {}),
    });
    const deferredReads = new Map([...reads].map(([path, { before }]) => {
      const held = Promise.withResolvers<Response>();
      const parsed = Promise.withResolvers<void>();
      const stale = respondToRead(path, before);
      const parse = stale.json.bind(stale);
      vi.spyOn(stale, "json").mockImplementation(async () => {
        const data = await parse();
        parsed.resolve();
        return data;
      });
      return [path, { held, parsed, stale }] as const;
    }));
    const unrelatedRead = Promise.withResolvers<Response>();
    const exportHistory = { exports: [] };
    const readCounts = new Map<string, number>();
    const write = vi.fn();
    let linked = false;
    mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(String(input), "http://localhost");
      if (pathname === matchPath && init?.method === "POST") {
        write(pathname, init.body);
        linked = true;
        return Promise.resolve(reply());
      }
      if (pathname === "/api/receipts") {
        expect(searchParams.get("status")).toBe("pending");
        expect(searchParams.get("limit")).toBe("50");
      }
      readCounts.set(pathname, (readCounts.get(pathname) ?? 0) + 1);
      if (pathname === exportPath) return unrelatedRead.promise;
      const read = reads.get(pathname);
      if (!read) throw new Error(`Unexpected receipt match request: ${pathname}`);
      return linked
        ? Promise.resolve(respondToRead(pathname, read.after))
        : deferredReads.get(pathname)!.held.promise;
    });

    const client = new QueryClient({ defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
      mutations: { retry: 1, retryDelay: 0 },
    } });
    const { result, unmount } = renderHook(() => ({
      match: useMatchReceipt(), receipt: useReceipt(matchTerms.receiptId),
      receipts: useReceipts({ status: "pending", limit: 50 }),
      transaction: useTransaction(matchTerms.transactionId), tags: useTags(), report: useReportsSpendingBreakdown(period),
      exports: useReportsExports(),
    }), { wrapper: createWrapper(client) });
    const onSuccess = vi.fn();
    const expectLinkedReads = () => {
      expect(result.current.receipt.data?.data).toEqual(linkedReceipt);
      expect(result.current.receipts.data).toEqual({ success: true, data: [], pagination: { total: 0, limit: 50, offset: 0 } });
      expect(result.current.transaction.data).toEqual(linkedPurchase);
      expect(result.current.tags.data).toEqual(linkedTags);
      expect(result.current.report.data).toEqual(spending("Raven Market"));
    };
    const releaseFirstReads = () => {
      for (const { held, stale } of deferredReads.values()) held.resolve(stale);
      unrelatedRead.resolve(respondToRead(exportPath, exportHistory));
    };
    try {
      await waitFor(() => {
        for (const path of [...reads.keys(), exportPath]) expect(readCounts.get(path)).toBe(1);
      });
      expect(result.current.receipt.data).toBeUndefined();
      expect(result.current.receipts.data).toBeUndefined();
      expect(result.current.transaction.data).toBeUndefined();
      expect(result.current.tags.data).toBeUndefined();
      expect(result.current.report.data).toBeUndefined();

      await act(async () => {
        const match = result.current.match.mutateAsync(matchTerms, { onSuccess });
        if (confirmed) await expect(match).resolves.toEqual(matchAck);
        else await expect(match).rejects.toThrow("The receipt link could not be confirmed.");
      });
      await waitFor(expectLinkedReads);
      expect(readCounts.get(exportPath)).toBe(1);
      expect(result.current.exports.data).toBeUndefined();

      // The network can deliver a held pre-link response even after TanStack cancels its query.
      await act(async () => {
        releaseFirstReads();
        await Promise.all([...deferredReads.values()].map(({ parsed }) => parsed.promise));
      });
      await waitFor(() => expect(result.current.exports.data).toEqual(exportHistory));
      expectLinkedReads();
      for (const path of reads.keys()) expect(readCounts.get(path)).toBe(2);
      expect(readCounts.get(exportPath)).toBe(1);
      expect(write).toHaveBeenCalledExactlyOnceWith(matchPath, JSON.stringify({ transactionId: matchTerms.transactionId }));
      expect(onSuccess).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(toast.success).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    } finally {
      releaseFirstReads();
      unmount();
      client.clear();
    }
  });

  it("preserves an explicit server refusal and leaves unrelated cache work alone", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: false, error: { code: "CONFLICT", message: "Already linked" } }, 409));
    const { client, result } = mountMatch();
    await act(async () => {
      await expect(result.current.mutateAsync(matchTerms)).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expectMatchReadsInvalidated(client, false);
  });

  it("keeps CSRF recovery for an explicitly refused request", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: { code: "CSRF_INVALID" } }, 403))
      .mockResolvedValueOnce(jsonResponse(matchAck));
    const { client, result } = mountMatch();
    await act(async () => {
      await expect(result.current.mutateAsync(matchTerms)).resolves.toEqual(matchAck);
    });
    expect(mockFetch.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      ["/api/receipts/r-1/match", "POST", '{"transactionId":"tx-1"}'],
      ["/api/receipts/r-1/match", "POST", '{"transactionId":"tx-1"}'],
    ]);
    expect(toast.success).toHaveBeenCalledOnce();
    expectMatchReadsInvalidated(client, true);
  });

  it("ignores a reply from an operation retired during the match", async () => {
    const operation = createOperationLifetime({ subject: "owner", household: "home" });
    activateOperationLifetime(operation);
    const pending = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(pending.promise);
    const { client, result } = mountMatch();
    const onSuccess = vi.fn(), onError = vi.fn();
    act(() => result.current.mutate(matchTerms, { onSuccess, onError }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledOnce());
    retireOperationLifetime(operation);
    pending.resolve(jsonResponse(matchAck));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0][0]).toBeInstanceOf(StaleOperationError);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expectMatchReadsInvalidated(client, false);
  });

  it("useCreateTransactionFromReceipt POSTs JSON with x-csrf-token", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }));

    const { result } = renderHook(() => useCreateTransactionFromReceipt(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync({
        receiptId: "r-1",
        data: {
          accountId: "acc-1",
          name: "Shoprite",
          amount: "150.00",
          date: "2026-07-01",
          receiptAction: "reviewed",
        },
      });
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/receipts/r-1/create-transaction");
    expect(JSON.parse(String(init?.body))).toMatchObject({ receiptAction: "reviewed" });
    expect(init?.method).toBe("POST");
    expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
  });

  it("useRetryMatch POSTs with x-csrf-token", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: { matched: false, transactionId: null } }));

    const { result } = renderHook(() => useRetryMatch(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync("r-1");
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/receipts/r-1/retry-match");
    expect(init?.method).toBe("POST");
    expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
    expect(init?.body).toBeUndefined();
  });

  it("useDeleteReceipt DELETEs with x-csrf-token", async () => {
    const id = "37b54280-9fe3-424e-b44b-000000000001";
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: { deleted: true, id } }));

    const { result } = renderHook(() => useDeleteReceipt(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync(id);
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`/api/receipts/${id}`);
    expect(init?.method).toBe("DELETE");
    expect(headerOf(init, "x-csrf-token")).toBe("test-csrf");
    expect(init?.body).toBeUndefined();
  });
});
