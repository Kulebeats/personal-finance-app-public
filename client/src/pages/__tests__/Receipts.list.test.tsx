/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ReceiptDto } from "@shared/receipt-dto";
import { receiptKeys } from "@/hooks/useReceipts";
import Receipts from "@/pages/Receipts";

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/session/ProtectedImage", () => ({ ProtectedImage: ({ alt }: { alt: string }) => <img alt={alt} /> }));
vi.mock("@/components/receipts/ReceiptScanModal", () => ({
  ReceiptScanModal: ({ open, onOpenChange, onUploadSuccess }: {
    open: boolean; onOpenChange: (open: boolean) => void; onUploadSuccess: (id: string) => void;
  }) => open ? <button onClick={() => { onUploadSuccess("new-upload"); onOpenChange(false); }}>Complete fixture upload</button> : null,
}));
vi.mock("@/components/receipts/ReceiptDetailModal", () => ({
  ReceiptDetailModal: ({ receiptId }: { receiptId: string | null }) => receiptId ? (
    <div role="dialog">{receiptId}<label>Receipt draft<input /></label></div>
  ) : null,
}));

function receipt(index: number, merchantName = `Receipt shop ${index}`, amount = "45.50"): ReceiptDto {
  const id = `37b54280-9fe3-424e-b44b-${String(index).padStart(12, "0")}`;
  return {
    id, originalFilename: "receipt.png", mimeType: "image/png", size: 64,
    ocrStatus: "completed", ocrData: { merchantName, amount }, ocrConfidence: "95.00",
    ocrProcessedAt: null, matchStatus: "pending", matchedTransactionId: null,
    imageUrl: `/api/receipts/${id}/ocr-image`, thumbnailUrl: `/api/receipts/${id}/thumbnail`,
    createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
  };
}

const firstPage = Array.from({ length: 50 }, (_, index) => receipt(index + 1));
const list = (data: ReceiptDto[], total = data.length, offset = 0) =>
  Response.json({ success: true, data, pagination: { total, limit: 50, offset } });
const path = (status = "all", offset = 0, search = "") =>
  `/api/receipts?status=${status}${search ? `&search=${encodeURIComponent(search)}` : ""}&limit=50${offset ? `&offset=${offset}` : ""}`;
const scanButton = () => screen.getAllByRole("button", { name: "Scan Receipt" });

let client: QueryClient | undefined;
function mount(read: (url: URL) => Response | Promise<Response>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/receipts" || (init?.method ?? "GET") !== "GET") throw new Error("Unexpected receipt request");
    calls.push(url.pathname + url.search);
    return read(url);
  }));
  render(<QueryClientProvider client={queryClient}><Receipts /></QueryClientProvider>);
  return { calls, queryClient, user: userEvent.setup() };
}

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([403, 404])("withdraws a warm receipt and its actions after HTTP %i, then retries the identical view", async status => {
  const pendingRefusal = Promise.withResolvers<Response>();
  const pendingRetry = Promise.withResolvers<Response>();
  const original = receipt(1, "Private fixture merchant", "842.50");
  const reply = vi.fn((): Response | Promise<Response> => pendingRetry.promise)
    .mockImplementationOnce(() => list([original]))
    .mockImplementationOnce(() => pendingRefusal.promise);
  const { calls, queryClient, user } = mount(reply);
  const card = await screen.findByRole("button", { name: /^View receipt from Private fixture merchant, 842\.50, uploaded / });
  await user.click(card);
  expect(screen.getByRole("dialog")).toBeVisible();
  await user.type(screen.getByLabelText("Receipt draft"), "Unsaved review");
  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.lists() }); });
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Unsaved review");
  pendingRefusal.resolve(Response.json({ success: false, error: { code: status === 403 ? "FORBIDDEN" : "NOT_FOUND",
    message: "private backend detail" } }, { status }));

  expect(await screen.findByRole("alert")).toHaveTextContent("Receipts could not be loaded.");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  expect(screen.queryByText(/Private fixture merchant|842\.50|private backend detail/)).not.toBeInTheDocument();
  expect(screen.queryByTestId("receipts-empty-state")).not.toBeInTheDocument();
  expect(scanButton()).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Retry loading receipts" }));
  await waitFor(() => expect(calls).toEqual([path(), path(), path()]));
  expect(screen.getByRole("status")).toHaveTextContent(/loading receipts/i);
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  pendingRetry.resolve(list([receipt(2, "Confirmed receipt after retry")]));
  expect(await screen.findByRole("button", { name: /^View receipt from Confirmed receipt after retry,/ })).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("rechecks All after a refusal instead of joining the old pending read", async () => {
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  let allReads = 0;
  const { calls, queryClient, user } = mount(url => {
    if (url.searchParams.get("status") === "matched") {
      return Response.json({ success: false, error: { code: "FORBIDDEN", message: "Private refusal" } }, { status: 403 });
    }
    return ++allReads === 1 ? old.promise : fresh.promise;
  });
  await waitFor(() => expect(calls).toEqual([path()]));
  await user.click(screen.getByRole("button", { name: "Matched" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Receipts could not be loaded.");
  await user.click(screen.getByRole("button", { name: "All" }));
  await waitFor(() => expect(calls).toEqual([path(), path("matched"), path()]));
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();

  const confirmed = receipt(2, "Fresh authorized receipt");
  fresh.resolve(list([confirmed]));
  expect(await screen.findByRole("button", { name: /^View receipt from Fresh authorized receipt,/ })).toBeVisible();
  const staleReply = list([receipt(1, "Receipt from before the refusal")]);
  const readOldBody = vi.spyOn(staleReply, "json");
  await act(async () => { old.resolve(staleReply); });
  await waitFor(() => expect(readOldBody).toHaveBeenCalledOnce());
  const allKey = receiptKeys.list(JSON.stringify({ status: "all", limit: 50 }));
  expect(queryClient.getQueryData(allKey)).toMatchObject({ data: [confirmed] });
  expect(screen.queryByRole("button", { name: /Receipt from before the refusal/ })).not.toBeInTheDocument();
});

it("keeps a list-opened draft through an offline pause and a fresh reconnect read", async () => {
  const refresh = Promise.withResolvers<Response>();
  const original = receipt(1, "Opened receipt");
  const read = vi.fn((): Response | Promise<Response> => Response.json({ success: true, data: [null] }))
    .mockImplementationOnce(() => list([original]))
    .mockImplementationOnce(() => refresh.promise);
  const { calls, queryClient, user } = mount(read);
  await user.click(await screen.findByRole("button", { name: /^View receipt from Opened receipt,/ }));
  await user.type(screen.getByLabelText("Receipt draft"), "Unsaved offline review");

  act(() => onlineManager.setOnline(false));
  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.lists() }); });
  expect(screen.getByRole("status")).toHaveTextContent("Connect to the internet to load receipts.");
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Unsaved offline review");
  expect(calls).toEqual([path()]);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(calls).toEqual([path(), path()]));
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Unsaved offline review");
  refresh.resolve(list([original]));
  expect(await screen.findByRole("button", { name: /^View receipt from Opened receipt,/ })).toBeVisible();
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Unsaved offline review");

  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.lists() }); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Receipts could not be loaded.");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it.each([503, 408, 429, "transport"] as const)("keeps a list-opened draft after %s until the same list is confirmed again", async failure => {
  const retry = Promise.withResolvers<Response>();
  const original = receipt(1, "Receipt under review");
  const read = vi.fn((): Response | Promise<Response> => list([]))
    .mockImplementationOnce(() => list([original]))
    .mockImplementationOnce(() => failure === "transport" ? Promise.reject(new TypeError("Fixture network failure")) :
      Response.json({ success: false, error: { message: "private backend detail" } }, { status: failure }))
    .mockImplementationOnce(() => retry.promise);
  const { calls, queryClient, user } = mount(read);
  await user.click(await screen.findByRole("button", { name: /^View receipt from Receipt under review,/ }));
  await user.type(screen.getByLabelText("Receipt draft"), "Keep the transiently interrupted draft");

  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.lists() }); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Receipts could not be loaded.");
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  expect(screen.queryByText(/private backend detail|Fixture network failure/)).not.toBeInTheDocument();
  expect(screen.getByRole("dialog")).toHaveTextContent(original.id);
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Keep the transiently interrupted draft");

  act(() => { void queryClient.refetchQueries({ queryKey: receiptKeys.lists(), type: "active" }); });
  await waitFor(() => expect(calls).toEqual([path(), path(), path()]));
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Keep the transiently interrupted draft");
  retry.resolve(list([original]));
  expect(await screen.findByRole("button", { name: /^View receipt from Receipt under review,/ })).toBeVisible();
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Keep the transiently interrupted draft");

  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.lists() }); });
  expect(await screen.findByTestId("receipts-empty-state")).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("opens an uploaded receipt outside the active filter and preserves its draft during a list refresh", async () => {
  const refresh = Promise.withResolvers<Response>();
  let matchedReads = 0;
  const read = (url: URL) => url.searchParams.get("status") === "matched" && ++matchedReads === 2 ? refresh.promise : list([]);
  const { calls, queryClient, user } = mount(read);
  await user.click(screen.getByRole("button", { name: "Matched" }));
  expect(await screen.findByText(/no receipts match/i)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Scan Receipt" }));
  await user.click(screen.getByRole("button", { name: "Complete fixture upload" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("new-upload");
  await user.type(screen.getByLabelText("Receipt draft"), "Reviewing uploaded receipt");

  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.lists() }); });
  await waitFor(() => expect(calls).toEqual([path(), path("matched"), path("matched")]));
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Reviewing uploaded receipt");
  refresh.resolve(list([]));
  expect(await screen.findByText(/no receipts match/i)).toBeVisible();
  expect(screen.getByLabelText("Receipt draft")).toHaveValue("Reviewing uploaded receipt");
});

it("loads one offset per navigation and resets to the first page for status and debounced search", async () => {
  const nextPage = Promise.withResolvers<Response>();
  const asMatched = (row: ReceiptDto): ReceiptDto => ({ ...row, matchStatus: "matched", matchedTransactionId: row.id });
  let matchedSecondPageReads = 0;
  const read = vi.fn((url: URL): Response | Promise<Response> => {
    const status = url.searchParams.get("status"), search = url.searchParams.get("search");
    const offset = Number(url.searchParams.get("offset") ?? 0);
    if (search === "needle") return list([]);
    if (offset === 50 && status === "all") return nextPage.promise;
    if (offset === 50) {
      if (++matchedSecondPageReads === 1) return Response.json({ success: false }, { status: 503 });
      return list([asMatched(receipt(52, "Status second page"))], 51, 50);
    }
    return list(status === "matched" ? firstPage.map(asMatched) : firstPage, 51);
  });
  const { calls, user } = mount(read);
  expect(await screen.findByText("Showing 1–50 of 51 receipts")).toBeVisible();
  const next = screen.getByRole("button", { name: "Next" });
  expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
  act(() => { fireEvent.click(next); fireEvent.click(next); });
  await waitFor(() => expect(calls).toEqual([path(), path("all", 50)]));
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  nextPage.resolve(list([receipt(51, "Second page receipt")], 51, 50));
  expect(await screen.findByText("Showing 51–51 of 51 receipts")).toBeVisible();
  expect(await screen.findByRole("button", { name: /^View receipt from Second page receipt,/ })).toBeVisible();
  expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled();

  await user.click(screen.getByRole("button", { name: "Matched" }));
  expect(await screen.findByText("Showing 1–50 of 51 receipts")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Receipts could not be loaded.");
  await user.click(screen.getByRole("button", { name: "Retry loading receipts" }));
  expect(await screen.findByRole("button", { name: /^View receipt from Status second page,/ })).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "Search receipts by merchant name or filename" }), "needle");
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  expect(await screen.findByText(/no receipts match/i)).toBeVisible();
  expect(scanButton()).toHaveLength(1);
  expect(calls).toEqual([path(), path("all", 50), path("matched"), path("matched", 50), path("matched", 50), path("matched", 0, "needle")]);
});

it("returns to the last available page when the previous last page disappears", async () => {
  let count = 51;
  const { calls, user } = mount(url => {
    if (url.searchParams.get("offset") === "50") {
      count = 50;
      return list([], count, 50);
    }
    return list(firstPage, count);
  });
  expect(await screen.findByText("Showing 1–50 of 51 receipts")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByText("Showing 1–50 of 50 receipts")).toBeVisible();
  expect(screen.queryByTestId("receipts-empty-state")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  expect(calls).toEqual([path(), path("all", 50), path()]);
});

it("refreshes the cached first page when Previous is clicked", async () => {
  const refresh = Promise.withResolvers<Response>();
  let firstReads = 0;
  const { calls, user } = mount(url => {
    if (url.searchParams.get("offset") === "50") return list([receipt(51, "Second page receipt")], 51, 50);
    return ++firstReads === 1 ? list(firstPage, 51) : refresh.promise;
  });
  expect(await screen.findByText("Showing 1–50 of 51 receipts")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByText("Showing 51–51 of 51 receipts")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Previous" }));
  await waitFor(() => expect(calls).toEqual([path(), path("all", 50), path()]));
  expect(screen.queryByRole("button", { name: /^View receipt from / })).not.toBeInTheDocument();
  refresh.resolve(list([receipt(1, "Refreshed first receipt"), ...firstPage.slice(1)], 51));
  expect(await screen.findByRole("button", { name: /^View receipt from Refreshed first receipt,/ })).toBeVisible();
  expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
});

it("distinguishes an offline first read, a malformed page and a confirmed first empty list", async () => {
  onlineManager.setOnline(false);
  const read = vi.fn(() => list([])).mockImplementationOnce(() => Response.json({
    success: true, data: [null], pagination: { total: 1, limit: 50, offset: 0 },
  }));
  const { calls, user } = mount(read);
  expect(await screen.findByRole("status")).toHaveTextContent("Connect to the internet to load receipts.");
  expect(calls).toEqual([]);
  expect(scanButton()).toHaveLength(1);
  act(() => onlineManager.setOnline(true));
  expect(await screen.findByRole("alert")).toHaveTextContent("Receipts could not be loaded.");
  expect(scanButton()).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Retry loading receipts" }));
  expect(await screen.findByTestId("receipts-empty-state")).toHaveTextContent("Upload your first receipt");
  expect(scanButton()).toHaveLength(2);
  expect(calls).toEqual([path(), path()]);
});
