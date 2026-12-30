/** @vitest-environment jsdom */
/**
 * QA-01 / J13: the receipt dialog saves what the user corrected, never the
 * raw scan and never a guessed amount or date. The real dialog, form and
 * hooks run; only the network and unrelated reads are replaced.
 */
import { keepPreviousData, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReceiptDto } from "@shared/receipt-dto";
import { clearCsrfToken } from "@/lib/api";
import { accountKeys } from "@/hooks/useAccounts";
import { receiptKeys } from "@/hooks/useReceipts";
import { transactionKeys } from "@/hooks/useTransactions";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { ReceiptDetailModal } from "../ReceiptDetailModal";

type Scan = { merchantName: string; amount: string; date: string; currency: string };
type WorkerResult = { onSuccess?: (data: Scan, confidence: number, rawText: string) => void };
type MatchCandidate = { id: string; name: string; date: string; type: string; amount: { amount: string; currency: string | null } };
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
const listResponse = (rows: MatchCandidate[]) => json({ success: true, data: rows });
const matchWindow = { startDate: "2026-11-11", endDate: "2026-12-09", limit: 100 };
const matchQueryKey = transactionKeys.list(matchWindow);
const matchUrl = "/api/transactions?limit=100&startDate=2026-11-11&endDate=2026-12-09";
const candidate = { id: "txn-1", name: "Raven Market", type: "expense", date: "2026-11-25", amount: { amount: "45.50", currency: "ZMW" } };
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
  let transactions: MatchCandidate[];
  let transactionRequests: string[];
  let readTransactions: () => Response | Promise<Response>;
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
    transactions = [];
    transactionRequests = [];
    readTransactions = () => listResponse(transactions);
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
      if (url.startsWith("/api/transactions?")) {
        transactionRequests.push(url);
        return readTransactions();
      }
      if (url.endsWith("/ocr-results")) {
        saved.push(JSON.parse(String(init?.body)));
        return saveScan();
      }
      if (url.endsWith("/match")) {
        const payload = JSON.parse(String(init?.body));
        matched.push(payload);
        return json({ success: true, data: { matched: true, receiptId: url.split("/").at(-2), transactionId: payload.transactionId } });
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
  afterEach(() => {
    cleanup();
    retireOperationLifetime();
    client.clear();
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });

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
  const matchButton = () => screen.queryByRole("button", { name: "Match to Selected Transaction" });

  async function openMatch() {
    await open();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Match Transaction" }), { button: 0 });
    return within(await screen.findByRole("tabpanel", { name: "Match Transaction" }));
  }

  function expectNoMatchCandidates(tab: ReturnType<typeof within>) {
    expect(tab.queryByText("Raven Market")).not.toBeInTheDocument();
    expect(tab.queryByText(/45\.50 ZMW/)).not.toBeInTheDocument();
    expect(tab.queryByText(/No (loaded )?transactions/)).not.toBeInTheDocument();
    expect(matchButton()).not.toBeInTheDocument();
    expect(matched).toEqual([]);
  }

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
    transactions = [candidate];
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
    transactions = [candidate];
    const tab = await openMatch();
    const row = await tab.findByRole("button", { name: /Raven Market.*ZMW/ });
    fireEvent.click(row);
    expect(matchButton()).toBeEnabled();
    const search = screen.getByRole("textbox", { name: "Search transactions" });
    fireEvent.change(search, { target: { value: "another merchant" } });
    expect(tab.getByText("No transactions match your search.")).toBeInTheDocument();
    expect(matchButton()).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(matchButton()).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Raven Market.*ZMW/ }));
    fireEvent.click(matchButton()!);
    await waitFor(() => expect(matched).toEqual([{ transactionId: "txn-1" }]));
  });

  it("withdraws cached candidates after a failed refresh and retries the same date window", async () => {
    transactions = [candidate];
    const tab = await openMatch();
    const search = tab.getByRole("textbox", { name: "Search transactions" });
    fireEvent.change(search, { target: { value: "raven" } });
    fireEvent.click(await tab.findByRole("button", { name: /Raven Market.*ZMW/ }));
    expect(matchButton()).toBeEnabled();

    readTransactions = () => json({ success: false, error: { message: "Unavailable" } }, 503);
    await act(async () => { await client.refetchQueries({ queryKey: matchQueryKey, exact: true }); });
    const alert = await tab.findByRole("alert");
    expect(alert).toHaveTextContent("Transactions could not be loaded.");
    expect(client.getQueryData(matchQueryKey)).toMatchObject({ transactions: [candidate] });
    expectNoMatchCandidates(tab);
    expect(search).toHaveValue("raven");

    const retry = deferred<Response>();
    readTransactions = () => retry.promise;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await tab.findByRole("status")).toHaveTextContent("Loading transactions...");
    expectNoMatchCandidates(tab);
    expect(transactionRequests).toEqual([matchUrl, matchUrl, matchUrl]);

    await act(async () => retry.resolve(listResponse([{ ...candidate, amount: { amount: "52.25", currency: "ZMW" } }])));
    const restored = await tab.findByRole("button", { name: /Raven Market.*52\.25 ZMW/ });
    expect(restored).toHaveAttribute("aria-pressed", "false");
    expect(matchButton()).not.toBeInTheDocument();
    expect(search).toHaveValue("raven");
    fireEvent.click(restored);
    fireEvent.click(matchButton()!);
    await waitFor(() => expect(matched).toEqual([{ transactionId: candidate.id }]));
  });

  it("preserves the selection on an ordinary successful refresh", async () => {
    transactions = [candidate];
    const tab = await openMatch();
    fireEvent.click(await tab.findByRole("button", { name: /Raven Market.*ZMW/ }));
    expect(matchButton()).toBeEnabled();

    const pending = deferred<Response>();
    readTransactions = () => pending.promise;
    act(() => { void client.refetchQueries({ queryKey: matchQueryKey, exact: true }); });
    expect(await tab.findByRole("status")).toHaveTextContent("Loading transactions...");
    expectNoMatchCandidates(tab);

    await act(async () => pending.resolve(listResponse([candidate])));
    expect(await tab.findByRole("button", { name: /Raven Market.*currently selected/ })).toHaveAttribute("aria-pressed", "true");
    expect(matchButton()).toBeEnabled();
  });

  it.each([
    { problem: "missing list data", data: undefined },
    { problem: "non-array list data", data: { transactions: [] } },
    { problem: "a null row among ordinary transactions", data: [candidate, null] },
    { problem: "an impossible date", data: [{ ...candidate, date: "2026-11-31" }] },
    { problem: "an invalid name", data: [{ ...candidate, name: 42 }] },
    { problem: "an invalid alternative name", data: [{ ...candidate, originalName: {} }] },
    { problem: "an invalid amount", data: [{ ...candidate, amount: { ...candidate.amount, amount: "12.30xyz" } }] },
    { problem: "an invalid amount with a legacy currency", data: [{ ...candidate, amount: { amount: "NaN", currency: null } }] },
    { problem: "a missing currency field", data: [{ ...candidate, amount: { amount: "12.30" } }] },
  ])("reports $problem in a successful response as unavailable", async ({ data }) => {
    readTransactions = () => json({ success: true, data });
    const tab = await openMatch();
    expect(await tab.findByRole("alert")).toHaveTextContent("Transactions could not be loaded.");
    expectNoMatchCandidates(tab);
  });

  it("recognizes a window containing only an older transaction with unknown currency", async () => {
    transactions = [{ ...candidate, name: "Legacy Market", amount: { amount: "12.30", currency: null } }];
    const tab = await openMatch();
    expect(await tab.findByText("No transactions have a confirmed currency for matching.")).toBeInTheDocument();
    expect(tab.queryByRole("alert")).not.toBeInTheDocument();
    expect(tab.queryByText("No transactions found in this date range.")).not.toBeInTheDocument();
    expect(tab.queryByText(/Legacy Market|12\.30/)).not.toBeInTheDocument();
    expect(matchButton()).not.toBeInTheDocument();
    expect(matched).toEqual([]);
  });

  it("keeps ordinary matches available in a window containing an older transaction with unknown currency", async () => {
    transactions = [candidate, { ...candidate, id: "txn-legacy", name: "Legacy Market", amount: { amount: "12.30", currency: null } }];
    const tab = await openMatch();
    expect(await tab.findByText("Transactions without a confirmed currency are unavailable for matching.")).toBeInTheDocument();
    const search = tab.getByRole("textbox", { name: "Search transactions" });
    fireEvent.change(search, { target: { value: "Legacy" } });
    expect(tab.getByText("No transactions with a confirmed currency match your search.")).toBeInTheDocument();
    expect(tab.queryByText(/Legacy Market|12\.30/)).not.toBeInTheDocument();
    expect(matchButton()).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "Raven" } });
    fireEvent.click(tab.getByRole("button", { name: /Raven Market.*ZMW/ }));
    fireEvent.click(matchButton()!);
    await waitFor(() => expect(matched).toEqual([{ transactionId: candidate.id }]));
  });

  it("shows a confirmed empty window only after the first read succeeds", async () => {
    const pending = deferred<Response>();
    readTransactions = () => pending.promise;
    const tab = await openMatch();
    expect(tab.getByRole("status")).toHaveTextContent("Loading transactions...");
    expectNoMatchCandidates(tab);
    fireEvent.change(tab.getByRole("textbox", { name: "Search transactions" }), { target: { value: "raven" } });
    await act(async () => pending.resolve(listResponse([])));
    expect(await tab.findByText("No transactions found in this date range.")).toBeInTheDocument();
    expect(tab.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says when a search covers only the loaded page of transactions", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ ...candidate, id: `txn-${index}` }));
    readTransactions = () => json({ success: true, data: firstPage, pagination: { total: 101, hasNext: true } });
    const tab = await openMatch();
    expect(await tab.findByText("Only the first page of transactions is shown.")).toBeInTheDocument();
    fireEvent.change(tab.getByRole("textbox", { name: "Search transactions" }), { target: { value: "cedar" } });
    expect(tab.getByText("No loaded transactions match your search.")).toBeInTheDocument();
    expect(tab.queryByText("No transactions found in this date range.")).not.toBeInTheDocument();
    expect(transactionRequests).toEqual([matchUrl]);
  });

  it("withdraws cached candidates while a refetch is paused and until it returns", async () => {
    transactions = [candidate];
    const tab = await openMatch();
    fireEvent.click(await tab.findByRole("button", { name: /Raven Market.*ZMW/ }));
    expect(matchButton()).toBeEnabled();

    const pending = deferred<Response>();
    readTransactions = () => pending.promise;
    act(() => {
      onlineManager.setOnline(false);
      void client.refetchQueries({ queryKey: matchQueryKey, exact: true });
    });
    expect(await tab.findByRole("status")).toHaveTextContent("Connect to the internet to load transactions.");
    expect(client.getQueryState(matchQueryKey)?.fetchStatus).toBe("paused");
    expect(client.getQueryData(matchQueryKey)).toMatchObject({ transactions: [candidate] });
    expectNoMatchCandidates(tab);
    expect(transactionRequests).toEqual([matchUrl]);

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(tab.getByRole("status")).toHaveTextContent("Loading transactions..."));
    expectNoMatchCandidates(tab);
    await act(async () => pending.resolve(listResponse([candidate])));
    expect(await tab.findByRole("button", { name: /Raven Market.*ZMW/ })).toHaveAttribute("aria-pressed", "false");
    expect(matchButton()).not.toBeInTheDocument();
  });

  it("withholds placeholder candidates from the previous receipt date window", async () => {
    client.setQueryDefaults(transactionKeys.all, { placeholderData: keepPreviousData });
    transactions = [candidate];
    const tab = await openMatch();
    fireEvent.click(await tab.findByRole("button", { name: /Raven Market.*ZMW/ }));
    expect(matchButton()).toBeEnabled();

    const pending = deferred<Response>();
    readTransactions = () => pending.promise;
    const updatedReceipt = { ...SCANNED, ocrData: { ...SCANNED.ocrData, date: "2026-12-27" } };
    act(() => client.setQueryData(receiptKeys.detail(SCANNED.id), { success: true, data: updatedReceipt }));
    expect(await tab.findByRole("status")).toHaveTextContent("Loading transactions...");
    expectNoMatchCandidates(tab);
    await act(async () => pending.resolve(listResponse([])));
    expect(await tab.findByText("No transactions found in this date range.")).toBeInTheDocument();
    expect(transactionRequests).toEqual([matchUrl, "/api/transactions?limit=100&startDate=2026-12-13&endDate=2027-01-10"]);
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
    transactions = [candidate];
    await open();
    expect(screen.queryByRole("button", { name: "Create Transaction" })).not.toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Match Transaction" }), { button: 0 });
    expect(await screen.findByRole("button", { name: /Raven Market.*ZMW/ })).toBeDisabled();
    expect(matchButton()).not.toBeInTheDocument();
  });
});
