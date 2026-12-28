/** @vitest-environment jsdom */
/**
 * QA-01 / J13: the receipt dialog saves what the user corrected, never the
 * raw scan and never a guessed amount or date. The real dialog, form and
 * hooks run; only the network and unrelated reads are replaced.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReceiptDto } from "@shared/receipt-dto";
import { clearCsrfToken } from "@/lib/api";
import { accountKeys } from "@/hooks/useAccounts";
import { receiptKeys } from "@/hooks/useReceipts";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { ReceiptDetailModal } from "../ReceiptDetailModal";

type Scan = { merchantName: string; amount: string; date: string; currency: string };
type WorkerResult = { onSuccess?: (data: Scan, confidence: number, rawText: string) => void };
type MatchCandidate = { id: string; name: string; date: string; type: string; amount: { amount: string; currency: string } };
const mock = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  cancelProcessing: vi.fn(),
  worker: vi.fn(),
  waitForBlob: Promise.resolve(),
  waitForWorker: Promise.resolve(),
  scan: {
    result: { merchantName: "Raven Market", amount: "45.50", date: "2026-11-25", currency: "ZMW" },
    confidence: 87,
    rawText: "RAVEN MARKET\nTOTAL ZMW 45.50",
  },
  preferences: {
    current: { autoCreateFromReceipt: false, requireOcrReview: true as boolean | undefined, ocrConfidenceThreshold: 70 },
    refused: false,
  },
  accounts: [{ id: "account-1", name: "Cash", currency: "ZMW" }],
  transactions: [] as MatchCandidate[],
}));
const { toastError, toastSuccess, scan, preferences } = mock;
vi.mock("@/hooks/useOcrProcessor", () => ({
  useOcrProcessor: () => ({
    processImage: mock.worker,
    cancelProcessing: mock.cancelProcessing,
    isProcessing: false,
    status: "",
  }),
}));
vi.mock("@/lib/protected-media", async (original) => ({
  ...await original<typeof import("@/lib/protected-media")>(),
  withProtectedBlob: async (source: string, use: (url: string) => Promise<unknown>) => {
    await mock.waitForBlob;
    return use(source);
  },
}));
vi.mock("sonner", () => ({ toast: { success: mock.toastSuccess, error: mock.toastError, info: vi.fn() } }));
vi.mock("@/components/session/ProtectedImage", () => ({ ProtectedImage: () => null }));
vi.mock("@/hooks/useAccounts", async (original) => ({
  ...await original<typeof import("@/hooks/useAccounts")>(),
  useAccounts: () => ({ data: mock.accounts, isLoading: false }),
}));
vi.mock("@/hooks/useTransactions", () => ({ useTransactions: () => ({ data: { transactions: mock.transactions }, isLoading: false }) }));
vi.mock("@/hooks/use-settings", () => ({
  useUserPreferences: () => ({ data: preferences.current, isError: preferences.refused }),
  useMerchants: () => ({ data: [], isLoading: false }),
}));

const SCANNED: ReceiptDto = {
  id: "receipt-1", originalFilename: "receipt.png", mimeType: "image/png", size: 2048,
  ocrStatus: "completed", ocrConfidence: "87.00", ocrProcessedAt: "2026-11-25T08:00:00.000Z",
  ocrData: { merchantName: "Raven Market", amount: "45.50", date: "2026-11-25" },
  matchStatus: "pending", matchedTransactionId: null,
  imageUrl: "/api/receipts/receipt-1/ocr-image", thumbnailUrl: null,
  createdAt: "2026-11-25T08:00:00.000Z", updatedAt: "2026-11-25T08:00:00.000Z",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const SCAN_ID = "e096a77f-2837-4f17-ace5-7a1cd29bb82a";
const scanSaved = () => json({ success: true, data: { autoMatched: false, canAutoCreate: true, receiptScanId: SCAN_ID } });
const provedScan = { ...scan.result };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe("ReceiptDetailModal", () => {
  let receipt: ReceiptDto;
  let created: unknown[];
  let saved: unknown[];
  let matched: unknown[];
  let saveScan: () => Response | Promise<Response>;
  let client: QueryClient;

  beforeEach(() => {
    receipt = SCANNED;
    created = [];
    saved = [];
    matched = [];
    saveScan = scanSaved;
    scan.result = { ...provedScan };
    scan.rawText = "RAVEN MARKET\nTOTAL ZMW 45.50";
    mock.waitForBlob = Promise.resolve();
    mock.waitForWorker = Promise.resolve();
    mock.accounts = [{ id: "account-1", name: "Cash", currency: "ZMW" }];
    mock.transactions = [];
    mock.worker.mockReset();
    mock.worker.mockImplementation(async (_url: string, invocation: WorkerResult) => {
      await mock.waitForWorker;
      invocation.onSuccess?.(scan.result, scan.confidence, scan.rawText);
    });
    preferences.refused = false;
    preferences.current = { autoCreateFromReceipt: false, requireOcrReview: true, ocrConfidenceThreshold: 70 };
    toastError.mockReset();
    toastSuccess.mockReset();
    clearCsrfToken();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/csrf-token")) return json({ csrfToken: "test-csrf" });
      if (url.endsWith("/ocr-results")) {
        saved.push(JSON.parse(String(init?.body)));
        return saveScan();
      }
      if (url.endsWith("/match")) {
        matched.push(JSON.parse(String(init?.body)));
        return json({ success: true, data: {} });
      }
      if (url.endsWith("/create-transaction")) {
        created.push(JSON.parse(String(init?.body)));
        return json({ success: true, data: { transactionId: "transaction-1", receiptId: receipt.id } }, 201);
      }
      if (url.endsWith("/api/receipts/receipt-1")) return json({ success: true, data: receipt });
      if (url.endsWith("/api/receipts/receipt-2")) return json({
        success: true,
        data: {
          ...SCANNED, id: "receipt-2", imageUrl: "/api/receipts/receipt-2/ocr-image",
          ocrData: { ...SCANNED.ocrData, amount: "77.70" },
        },
      });
      throw new Error(`Unexpected request: ${url}`);
    }));
  });
  afterEach(() => { cleanup(); retireOperationLifetime(); client.clear(); vi.unstubAllGlobals(); });

  const dialog = (id: string | null) => (
    <QueryClientProvider client={client}>
      <ReceiptDetailModal receiptId={id} onOpenChange={() => undefined} />
    </QueryClientProvider>
  );

  async function open() {
    render(dialog("receipt-1"));
    return screen.findByLabelText("Total Amount");
  }

  const rescan = () => fireEvent.click(screen.getByRole("button", { name: "Re-scan Receipt" }));
  const createButton = () => screen.getByRole("button", { name: "Create Transaction" });

  it("saves the corrected amount and date, and refreshes the balances they move", async () => {
    const refresh = vi.spyOn(client, "invalidateQueries");
    const amount = await open();
    fireEvent.change(amount, { target: { value: "54.05" } });
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-11-24" } });
    fireEvent.click(createButton());

    await waitFor(() => expect(created).toEqual([expect.objectContaining({
      accountId: "account-1", name: "Raven Market", amount: "54.05", date: "2026-11-24", receiptAction: "reviewed",
    })]));
    await waitFor(() => expect(refresh).toHaveBeenCalledWith({ queryKey: accountKeys.all }));
  });

  it("saves a merchant name typed in place of a misread one", async () => {
    await open();
    fireEvent.click(screen.getByRole("combobox", { name: "Merchant" }));
    fireEvent.change(await screen.findByPlaceholderText("Search or type a name..."), { target: { value: " Cedar Stores " } });
    fireEvent.click(await screen.findByRole("option", { name: 'Use "Cedar Stores"' }));
    fireEvent.click(createButton());

    await waitFor(() => expect(created).toEqual([expect.objectContaining({ name: "Cedar Stores", amount: "45.50" })]));
  });

  it("asks for a total the scan missed instead of saving zero", async () => {
    receipt = { ...SCANNED, ocrData: { merchantName: "Raven Market", date: "2026-11-25" } };
    await open();
    fireEvent.click(createButton());

    expect(await screen.findByText("Enter the total, for example 125.50")).toBeInTheDocument();
    expect(created).toEqual([]);
  });

  describe("a new scan with auto-create on", () => {
    async function scanAgain(settings: Partial<typeof preferences.current>) {
      preferences.current = { ...preferences.current, autoCreateFromReceipt: true, ...settings };
      await open();
      rescan();
      // The dialog decides in the same step as this message, so a second mutation would exist by now.
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("OCR processing complete"));
    }

    it("saves the scan as an expense when no review is required", async () => {
      await scanAgain({ requireOcrReview: false });
      expect(saved).toEqual([expect.objectContaining({ allowAutomaticMatch: true })]);
      await waitFor(() => expect(created).toEqual([expect.objectContaining({
        amount: "45.50", date: "2026-11-25", receiptAction: "automatic", receiptCurrency: "ZMW", receiptScanId: SCAN_ID,
      })]));
    });

    it.each([
      ["no explicit total appears in the scan", "RAVEN MARKET", "ZMW", "45.50"],
      ["the full text exceeds the save limit", "RAVEN MARKET\nTOTAL ZMW 45.50\n" + "x".repeat(10_001), "ZMW", "45.50"],
      ["the scan does not prove currency", "RAVEN MARKET\nTOTAL 45.50", "ZMW", "45.50"],
      ["the extracted amount disagrees with the printed total", "RAVEN MARKET\nTOTAL ZMW 45.50", "ZMW", "95.50"],
      ["the extracted currency disagrees with the printed total", "RAVEN MARKET\nTOTAL ZMW 45.50", "USD", "45.50"],
      ["the printed currency disagrees with the account", "RAVEN MARKET\nTOTAL USD 45.50", "USD", "45.50"],
    ])("keeps a draft when %s", async (_case, rawText, currency, amount) => {
      scan.rawText = rawText;
      scan.result = { ...provedScan, currency, amount };
      await scanAgain({ requireOcrReview: false });
      expect(saved).toEqual([expect.objectContaining({ allowAutomaticMatch: false })]);
      expect(client.getMutationCache().getAll()).toHaveLength(1);
      expect(created).toEqual([]);
    });

    it.each([
      ["matching status is absent", { canAutoCreate: true, receiptScanId: SCAN_ID }],
      ["creation permission is absent", { autoMatched: false, receiptScanId: SCAN_ID }],
      ["creation permission is refused", { autoMatched: false, canAutoCreate: false, receiptScanId: SCAN_ID }],
      ["the originating scan ID is absent", { autoMatched: false, canAutoCreate: true }],
    ])("keeps the draft when %s in the save result", async (_case, data) => {
      saveScan = () => json({ success: true, data });
      await scanAgain({ requireOcrReview: false });
      expect(client.getMutationCache().getAll()).toHaveLength(1);
      expect(created).toEqual([]);
    });

    it.each([
      ["a review is required", { requireOcrReview: true }, false],
      ["the review preference is unavailable", { requireOcrReview: undefined }, false],
      ["the scan scores below the user's threshold", { requireOcrReview: false, ocrConfidenceThreshold: 90 }, false],
      ["the server already matched the receipt", { requireOcrReview: false }, true],
    ])("creates no expense when %s", async (_case, settings, autoMatched) => {
      saveScan = () => json({ success: true, data: { autoMatched, canAutoCreate: true, receiptScanId: SCAN_ID } });
      await scanAgain(settings);
      expect(saved).toEqual([expect.objectContaining({ allowAutomaticMatch: autoMatched })]);
      expect(client.getMutationCache().getAll()).toHaveLength(1);
      expect(created).toEqual([]);
    });
  });

  it("says so when the scanned details could not be saved", async () => {
    saveScan = () => json({ success: false, error: { code: "VALIDATION_ERROR", message: "Refused" } }, 400);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Re-scan Receipt" }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(String(toastError.mock.calls[0][0])).toContain("The scanned details could not be saved.");
  });

  it("preserves corrected fields on refresh and starts another receipt with its own values", async () => {
    const { rerender } = render(dialog("receipt-1"));
    const amount = await screen.findByLabelText("Total Amount");
    fireEvent.change(amount, { target: { value: "54.05" } });
    const refreshed = { ...SCANNED, ocrData: { ...SCANNED.ocrData, amount: "62.00", date: "2026-11-26" } };
    act(() => client.setQueryData(receiptKeys.detail(SCANNED.id), { success: true, data: refreshed }));
    await waitFor(() => expect(screen.getByLabelText("Date")).toHaveValue("2026-11-26"));
    expect(amount).toHaveValue(54.05);

    rerender(dialog("receipt-2"));
    expect(await screen.findByLabelText("Total Amount")).toHaveValue(77.7);
  });

  it("keeps dirty review fields across tabs and saves a later scan as a draft", async () => {
    preferences.current = { autoCreateFromReceipt: true, requireOcrReview: false, ocrConfidenceThreshold: 70 };
    const amount = await open();
    fireEvent.change(amount, { target: { value: "54.05" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Match Transaction" }), { button: 0 });
    await screen.findByRole("textbox", { name: "Search transactions" });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Extracted Data" }), { button: 0 });
    expect(screen.getByLabelText("Total Amount")).toHaveValue(54.05);

    rescan();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("OCR processing complete"));
    expect(saved).toEqual([expect.objectContaining({ allowAutomaticMatch: false })]);
    expect(created).toEqual([]);
  });

  it("blocks both posting and linking when the receipt shows a different currency", async () => {
    receipt = { ...SCANNED, ocrData: { ...SCANNED.ocrData, currency: "USD" } };
    mock.transactions = [{ id: "txn-1", name: "Raven Market", type: "expense", date: "2026-11-25", amount: { amount: "45.50", currency: "ZMW" } }];
    await open();
    expect(screen.getByRole("combobox", { name: "Account" })).toHaveTextContent("Cash (ZMW)");
    expect(screen.getByText(/Select a USD account/)).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Match Transaction" }), { button: 0 });
    const row = await screen.findByRole("button", { name: /Raven Market.*ZMW/ });
    expect(row).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Match to Selected Transaction" })).not.toBeInTheDocument();
  });

  it("clears a match selection when the transaction leaves the current list", async () => {
    const transaction = { id: "txn-1", name: "Raven Market", type: "expense", date: "2026-11-25", amount: { amount: "45.50", currency: "ZMW" } };
    mock.transactions = [transaction];
    await open();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Match Transaction" }), { button: 0 });
    const row = await screen.findByRole("button", { name: /Raven Market.*ZMW/ });
    const matchButton = () => screen.queryByRole("button", { name: "Match to Selected Transaction" });
    fireEvent.click(row);
    expect(matchButton()).toBeEnabled();
    const search = screen.getByRole("textbox", { name: "Search transactions" });
    fireEvent.change(search, { target: { value: "another merchant" } });
    expect(matchButton()).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(matchButton()).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Raven Market.*ZMW/ }));
    fireEvent.click(matchButton()!);
    await waitFor(() => expect(matched).toEqual([{ transactionId: "txn-1" }]));
  });

  it("ignores a delayed blob after A to B to A", async () => {
    const blob = deferred<void>();
    mock.waitForBlob = blob.promise;
    const { rerender } = render(dialog("receipt-1"));
    await screen.findByLabelText("Total Amount");
    rescan();
    rerender(dialog("receipt-2"));
    await screen.findByLabelText("Total Amount");
    rerender(dialog("receipt-1"));
    await screen.findByLabelText("Total Amount");
    await act(async () => { blob.resolve(); });
    expect(mock.worker).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("ignores a worker completion after the account changes and changes back", async () => {
    const worker = deferred<void>();
    mock.waitForWorker = worker.promise;
    const { rerender } = render(dialog("receipt-1"));
    await screen.findByLabelText("Total Amount");
    rescan();
    await waitFor(() => expect(mock.worker).toHaveBeenCalledTimes(1));
    mock.accounts = [{ id: "account-2", name: "Dollar card", currency: "USD" }];
    rerender(dialog("receipt-1"));
    mock.accounts = [{ id: "account-1", name: "Cash", currency: "ZMW" }];
    rerender(dialog("receipt-1"));
    await act(async () => { worker.resolve(); });
    expect(saved).toEqual([]);
    expect(created).toEqual([]);
  });

  it.each(["close", "preference refusal", "dirty correction", "session change", "superseding scan"])(
    "ignores a delayed save after %s",
    async (change) => {
      preferences.current = { autoCreateFromReceipt: true, requireOcrReview: false, ocrConfidenceThreshold: 70 };
      activateOperationLifetime(createOperationLifetime());
      const save = deferred<Response>();
      saveScan = () => save.promise;
      const { rerender } = render(dialog("receipt-1"));
      await screen.findByLabelText("Total Amount");
      rescan();
      await waitFor(() => expect(saved).toEqual([expect.objectContaining({ allowAutomaticMatch: true })]));

      switch (change) {
        case "close":
          fireEvent.click(screen.getByRole("button", { name: "Close" }));
          break;
        case "preference refusal":
          preferences.refused = true;
          rerender(dialog("receipt-1"));
          break;
        case "dirty correction":
          fireEvent.change(screen.getByLabelText("Total Amount"), { target: { value: "54.05" } });
          break;
        case "session change":
          activateOperationLifetime(createOperationLifetime());
          break;
        case "superseding scan":
          scan.rawText = "RAVEN MARKET";
          saveScan = scanSaved;
          rescan();
          await waitFor(() => expect(saved).toHaveLength(2));
          break;
      }

      await act(async () => { save.resolve(scanSaved()); });
      const mutations = client.getMutationCache().getAll();
      await waitFor(() => expect(mutations[0].state.status).not.toBe("pending"));
      expect(client.getMutationCache().getAll()).toHaveLength(change === "superseding scan" ? 2 : 1);
      expect(created).toEqual([]);
    },
  );

  it("offers no second transaction for a receipt that already has one", async () => {
    receipt = { ...SCANNED, matchStatus: "matched", matchedTransactionId: "transaction-1" };
    await open();
    expect(screen.queryByRole("button", { name: "Create Transaction" })).not.toBeInTheDocument();
  });
});
