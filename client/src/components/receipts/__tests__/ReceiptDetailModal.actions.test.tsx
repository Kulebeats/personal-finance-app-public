/** @vitest-environment jsdom */
import { useState } from "react";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReceiptDto } from "@shared/receipt-dto";
import type { OcrExtractedData } from "@shared/schema";
import { receiptKeys, useReceipts } from "@/hooks/useReceipts";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient } from "@/lib/queryClient";
import { ReceiptDetailModal } from "../ReceiptDetailModal";

type ScanResult = { onSuccess: (data: OcrExtractedData, confidence: number, rawText: string) => void };
const mocks = vi.hoisted(() => ({
  worker: vi.fn<(source: string, result: ScanResult) => Promise<void>>(),
  cancel: vi.fn(), success: vi.fn(), info: vi.fn(), error: vi.fn(),
}));
vi.mock("@/hooks/useOcrProcessor", async () => {
  const { useCallback, useState: useWorkerState } = await import("react");
  return {
    useOcrProcessor: () => {
      const [isProcessing, setProcessing] = useWorkerState(false);
      const processImage = useCallback(async (source: string, result: ScanResult) => {
        setProcessing(true);
        try { await mocks.worker(source, result); } finally { setProcessing(false); }
      }, []);
      return { processImage, cancelProcessing: mocks.cancel, isProcessing, status: "" };
    },
  };
});
vi.mock("@/lib/protected-media", async original => ({
  ...await original<typeof import("@/lib/protected-media")>(),
  withProtectedBlob: async (source: string, read: (url: string) => Promise<unknown>) => read(source),
}));
vi.mock("@/components/session/ProtectedImage", () => ({ ProtectedImage: () => null }));
vi.mock("@/hooks/use-settings", () => ({
  useUserPreferences: () => ({ data: { autoCreateFromReceipt: false, requireOcrReview: true, ocrConfidenceThreshold: 70 } }),
  useMerchants: () => ({ data: [] }),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.success, info: mocks.info, error: mocks.error } }));

const ID = "37b54280-9fe3-424e-b44b-000000000001";
const TRANSACTION = "37b54280-9fe3-424e-b44b-000000000002";
const ACTOR = { subject: "37b54280-9fe3-424e-b44b-000000000003", household: "37b54280-9fe3-424e-b44b-000000000004" };
const LIST = "/api/receipts";
const DETAIL = `/api/receipts/${ID}`;
const RETRY = `${DETAIL}/retry-match`;
const OCR = `${DETAIL}/ocr-results`;
const DATE = "2026-11-25";
const UPDATED = `${DATE}T08:00:00.000Z`;
const SCANNED: ReceiptDto = {
  id: ID, originalFilename: "receipt.png", mimeType: "image/png", size: 2048,
  ocrStatus: "completed", ocrData: { merchantName: "Raven Market", amount: "45.50", currency: "ZMW", date: DATE },
  ocrConfidence: "87.00", ocrProcessedAt: UPDATED, matchStatus: "pending", matchedTransactionId: null,
  imageUrl: `${DETAIL}/ocr-image`, thumbnailUrl: null, createdAt: UPDATED, updatedAt: UPDATED,
};
const reply = (data: unknown) => Response.json({ success: true, data });

type Answer = () => Response | Promise<Response>;
type Fixtures = { receipt?: ReceiptDto; retry?: Answer; remove?: Answer; store?: Answer; receiptRemoved?: () => boolean };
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
  mocks.worker.mockReset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function open({ receipt = SCANNED, retry, remove, store, receiptRemoved = () => false }: Fixtures = {}) {
  const queryClient = createDataQueryClient();
  queryClient.setDefaultOptions({
    ...queryClient.getDefaultOptions(),
    queries: { retry: false, refetchOnWindowFocus: false },
  });
  client = queryClient;
  const receiptReads: string[] = [];
  const writes: { path: string; method: string; body: RequestInit["body"] }[] = [];
  const closed = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (path === DETAIL || path === LIST) receiptReads.push(path);
      if (path === DETAIL) return receiptRemoved()
        ? Response.json({ success: false, error: { code: "NOT_FOUND", message: "Receipt not found" } }, { status: 404 })
        : reply(receipt);
      if (path === LIST) {
        const data = receiptRemoved() ? [] : [receipt];
        return Response.json({ success: true, data, pagination: { total: data.length, limit: 50, offset: 0 } });
      }
      if (path === "/api/accounts") return reply([{ id: "account-1", name: "Cash", currency: "ZMW" }]);
      if (path === "/api/csrf-token") return Response.json({ csrfToken: "fixture-csrf" });
      if (path === "/api/transactions") return reply([]);
    } else {
      writes.push({ path, method, body: init?.body });
      if (path === RETRY && method === "POST" && retry) return retry();
      if (path === DETAIL && method === "DELETE" && remove) return remove();
      if (path === OCR && method === "POST" && store) return store();
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  }));
  function Dialog() {
    useReceipts({ limit: 50 });
    const [visible, setVisible] = useState(true);
    return <ReceiptDetailModal receiptId={visible ? ID : null} onOpenChange={next => {
      closed(next);
      setVisible(next);
    }} />;
  }
  render(<QueryClientProvider client={queryClient}><Dialog /></QueryClientProvider>);
  return { writes, closed, queryClient, receiptReads };
}

const findRetry = () => screen.findByRole("button", { name: "Retry matching" });
const findAmount = () => screen.findByLabelText("Total Amount");
const findScan = () => screen.findByRole("button", { name: "Re-scan Receipt" });

function expectRetryBlocked() {
  const retry = screen.queryByRole("button", { name: "Retry matching" });
  if (retry) expect(retry).toBeDisabled();
}

it("sends one retry after two synchronous clicks and keeps the completed receipt open after a miss", async () => {
  const pending = Promise.withResolvers<Response>();
  const { writes, closed } = open({ retry: () => pending.promise });
  const details = within(await screen.findByRole("tabpanel", { name: "Extracted Data" }));
  const retry = await details.findByRole("button", { name: "Retry matching" });
  act(() => {
    fireEvent.click(retry);
    fireEvent.click(retry);
  });
  await waitFor(() => expect(writes).toEqual([{ path: RETRY, method: "POST", body: undefined }]));
  expectRetryBlocked();
  expect(closed).not.toHaveBeenCalled();
  pending.resolve(reply({ matched: false, transactionId: null }));
  await waitFor(() => expect(mocks.info).toHaveBeenCalledWith("This attempt did not match the receipt."));
  await waitFor(async () => expect(await findRetry()).toBeEnabled());
  expect(await findAmount()).toHaveValue(45.5);
  expect(closed).not.toHaveBeenCalled();
  expect(writes).toHaveLength(1);
});

it("holds Retry matching while a correction is dirty", async () => {
  const { writes } = open();
  const retry = await findRetry();
  expect(retry).toBeEnabled();
  const total = await findAmount();
  fireEvent.change(total, { target: { value: "54.05" } });
  await waitFor(() => expectRetryBlocked());
  await act(async () => { fireEvent.click(retry); });
  expect(total).toHaveValue(54.05);
  expect(writes).toEqual([]);
});

it("keeps Retry matching blocked during OCR and while its results are being stored", async () => {
  const processing = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<Response>();
  mocks.worker.mockImplementation(async (_source, result) => {
    await processing.promise;
    result.onSuccess({ ...SCANNED.ocrData, amount: "45.50" }, 87, "TOTAL ZMW 45.50");
  });
  const { writes } = open({ store: () => saving.promise });
  const retry = await findRetry();
  const scan = await findScan();
  await waitFor(() => expect(scan).toBeEnabled());
  fireEvent.click(scan);
  await waitFor(() => {
    expect(mocks.worker).toHaveBeenCalledOnce();
    expectRetryBlocked();
  });
  await act(async () => { fireEvent.click(retry); });
  expect(writes).toEqual([]);

  processing.resolve();
  await waitFor(() => {
    expect(writes).toEqual([expect.objectContaining({ path: OCR, method: "POST" })]);
    expectRetryBlocked();
  });
  expect(await findScan()).toBeInTheDocument();
  expectRetryBlocked();
  await act(async () => { fireEvent.click(retry); });
  expect(writes).toHaveLength(1);
  saving.resolve(reply({ id: ID, ocrStored: true, autoMatched: false }));
  await waitFor(async () => expect(await findRetry()).toBeEnabled());
  expect(writes).toHaveLength(1);
});

it("withholds Retry matching on a linked receipt", async () => {
  const { writes } = open({ receipt: { ...SCANNED, matchStatus: "matched", matchedTransactionId: TRANSACTION } });
  expect(await screen.findByText("Matched")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry matching" })).not.toBeInTheDocument();
  expect(writes).toEqual([]);
});

it.each([TRANSACTION, ID])("closes only when the DELETE acknowledgement names this receipt (%s)", async id => {
  const pending = Promise.withResolvers<Response>();
  let removed = false;
  const { writes, closed, queryClient, receiptReads } = open({
    remove: () => pending.promise, receiptRemoved: () => removed,
  });
  fireEvent.click(await screen.findByRole("button", { name: "Delete Receipt" }));
  const confirmation = within(await screen.findByRole("alertdialog", { name: "Delete Receipt?" }));
  const remove = confirmation.getByRole("button", { name: "Delete" });
  act(() => {
    fireEvent.click(remove);
    fireEvent.click(remove);
  });
  await waitFor(() => expect(writes).toEqual([{ path: DETAIL, method: "DELETE", body: undefined }]));
  expect(closed).not.toHaveBeenCalled();
  removed = id === ID;
  pending.resolve(reply({ deleted: true, id }));
  if (id === ID) {
    await waitFor(() => expect(closed).toHaveBeenCalledExactlyOnceWith(false));
    expect(screen.queryByRole("dialog", { name: "Receipt Details" })).not.toBeInTheDocument();
    await waitFor(() => expect(queryClient.getQueryData(receiptKeys.list('{"limit":50}'))).toMatchObject({ data: [] }));
    const cached = queryClient.getQueryState(receiptKeys.detail(ID));
    expect(!cached || cached.isInvalidated).toBe(true);
    expect([...receiptReads].sort()).toEqual([LIST, LIST, DETAIL]);
    expect(mocks.error).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(
      "The receipt deletion could not be confirmed.", expect.objectContaining({ description: expect.any(String) })));
    expect(closed).not.toHaveBeenCalled();
    expect(await screen.findByRole("dialog", { name: "Receipt Details" })).toBeVisible();
    await waitFor(() => expect([...receiptReads].sort()).toEqual([LIST, LIST, DETAIL, DETAIL]));
    expect(mocks.success).not.toHaveBeenCalled();
  }
  expect(writes).toHaveLength(1);
});
