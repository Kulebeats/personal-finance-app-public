/** @vitest-environment jsdom */
/**
 * QA-01 / J13: the receipt dialog saves what the user corrected, never the
 * raw scan and never a guessed amount or date. The real dialog, form and
 * hooks run; only the network and unrelated reads are replaced.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReceiptDto } from "@shared/receipt-dto";
import { clearCsrfToken } from "@/lib/api";
import { accountKeys } from "@/hooks/useAccounts";
import { ReceiptDetailModal } from "../ReceiptDetailModal";

type Scan = { merchantName: string; amount: string; date: string };
const { toastError, toastSuccess, scan, preferences } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  scan: { result: { merchantName: "Raven Market", amount: "45.50", date: "2026-11-25" }, confidence: 87 },
  preferences: { current: { autoCreateFromReceipt: false, requireOcrReview: true, ocrConfidenceThreshold: 70 } },
}));
vi.mock("@/hooks/useOcrProcessor", () => ({
  useOcrProcessor: ({ onSuccess }: { onSuccess: (data: Scan, confidence: number, rawText: string) => void }) => ({
    processImage: async () => onSuccess(scan.result, scan.confidence, "RAVEN MARKET"), isProcessing: false, status: "",
  }),
}));
vi.mock("@/lib/protected-media", async (original) => ({
  ...await original<typeof import("@/lib/protected-media")>(),
  withProtectedBlob: async (source: string, use: (url: string) => Promise<unknown>) => use(source),
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError, info: vi.fn() } }));
vi.mock("@/components/session/ProtectedImage", () => ({ ProtectedImage: () => null }));
vi.mock("@/hooks/useAccounts", async (original) => ({
  ...await original<typeof import("@/hooks/useAccounts")>(),
  useAccounts: () => ({ data: [{ id: "account-1", name: "Cash" }], isLoading: false }),
}));
vi.mock("@/hooks/useTransactions", () => ({ useTransactions: () => ({ data: { transactions: [] }, isLoading: false }) }));
vi.mock("@/hooks/use-settings", () => ({
  useUserPreferences: () => ({ data: preferences.current }),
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

describe("ReceiptDetailModal", () => {
  let receipt: ReceiptDto;
  let created: unknown[];
  let saveScan: () => Response;
  let client: QueryClient;

  beforeEach(() => {
    receipt = SCANNED;
    created = [];
    saveScan = () => json({ success: true, data: { autoMatched: false } });
    preferences.current = { autoCreateFromReceipt: false, requireOcrReview: true, ocrConfidenceThreshold: 70 };
    toastError.mockReset();
    toastSuccess.mockReset();
    clearCsrfToken();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/csrf-token")) return json({ csrfToken: "test-csrf" });
      if (url.endsWith("/ocr-results")) return saveScan();
      if (url.endsWith("/create-transaction")) {
        created.push(JSON.parse(String(init?.body)));
        return json({ success: true, data: { transactionId: "transaction-1", receiptId: receipt.id } }, 201);
      }
      if (url.endsWith("/api/receipts/receipt-1")) return json({ success: true, data: receipt });
      throw new Error(`Unexpected request: ${url}`);
    }));
  });
  afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); });

  async function open() {
    render(<QueryClientProvider client={client}>
      <ReceiptDetailModal receiptId="receipt-1" onOpenChange={() => undefined} />
    </QueryClientProvider>);
    return screen.findByLabelText("Total Amount");
  }
  const createButton = () => screen.getByRole("button", { name: "Create Transaction" });

  it("saves the corrected amount and date, and refreshes the balances they move", async () => {
    const refresh = vi.spyOn(client, "invalidateQueries");
    const amount = await open();
    fireEvent.change(amount, { target: { value: "54.05" } });
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-11-24" } });
    fireEvent.click(createButton());

    await waitFor(() => expect(created).toEqual([expect.objectContaining({
      accountId: "account-1", name: "Raven Market", amount: "54.05", date: "2026-11-24",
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
      fireEvent.click(screen.getByRole("button", { name: "Re-scan Receipt" }));
      // The dialog decides in the same step as this message, so a second mutation would exist by now.
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("OCR processing complete"));
    }

    it("saves the scan as an expense when no review is required", async () => {
      await scanAgain({ requireOcrReview: false });
      await waitFor(() => expect(created).toEqual([expect.objectContaining({ amount: "45.50", date: "2026-11-25" })]));
    });

    it.each([
      ["a review is required", { requireOcrReview: true }, false],
      ["the scan scores below the user's threshold", { requireOcrReview: false, ocrConfidenceThreshold: 90 }, false],
      ["the server already matched the receipt", { requireOcrReview: false }, true],
    ])("saves nothing when %s", async (_case, settings, autoMatched) => {
      saveScan = () => json({ success: true, data: { autoMatched } });
      await scanAgain(settings);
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

  it("offers no second transaction for a receipt that already has one", async () => {
    receipt = { ...SCANNED, matchStatus: "matched", matchedTransactionId: "transaction-1" };
    await open();
    expect(screen.queryByRole("button", { name: "Create Transaction" })).not.toBeInTheDocument();
  });
});
