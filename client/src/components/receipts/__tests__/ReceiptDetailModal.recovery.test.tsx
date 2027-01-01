/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReceiptDto } from "@shared/receipt-dto";
import { accountKeys } from "@/hooks/useAccounts";
import { receiptKeys } from "@/hooks/useReceipts";
import type { Account } from "@/lib/api";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { ReceiptDetailModal } from "../ReceiptDetailModal";

vi.mock("@/hooks/useOcrProcessor", () => ({
  useOcrProcessor: () => ({ processImage: vi.fn(), cancelProcessing: vi.fn(), isProcessing: false, status: "" }),
}));
vi.mock("@/hooks/use-settings", () => ({
  useUserPreferences: () => ({ data: { autoCreateFromReceipt: false, requireOcrReview: true, ocrConfidenceThreshold: 70 } }),
  useMerchants: () => ({ data: [] }),
}));
vi.mock("@/components/session/ProtectedImage", () => ({ ProtectedImage: ({ alt }: { alt: string }) => <img alt={alt} /> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const RECEIPT_ID = "37b54280-9fe3-424e-b44b-000000000001";
const OTHER_RECEIPT_ID = "37b54280-9fe3-424e-b44b-000000000002";
const POSTED_ID = "37b54280-9fe3-424e-b44b-000000000003";
const ACTOR = { subject: "37b54280-9fe3-424e-b44b-000000000004", household: "37b54280-9fe3-424e-b44b-000000000005" };
const DATE = "2026-11-25";
const UPDATED = `${DATE}T08:00:00.000Z`;
const DETAIL = `/api/receipts/${RECEIPT_ID}`;
const ACCOUNTS = "/api/accounts";

const SCANNED: ReceiptDto = {
  id: RECEIPT_ID, originalFilename: "raven-receipt.png", mimeType: "image/png", size: 2048,
  ocrStatus: "completed", ocrData: { merchantName: "Raven Market", amount: "45.50", currency: "ZMW", date: DATE },
  ocrConfidence: "87.00", ocrProcessedAt: UPDATED, matchStatus: "pending", matchedTransactionId: null,
  imageUrl: `${DETAIL}/ocr-image`, thumbnailUrl: null, createdAt: UPDATED, updatedAt: UPDATED,
};
const LINKED: ReceiptDto = { ...SCANNED, matchStatus: "matched", matchedTransactionId: POSTED_ID };
const CASH: Account = {
  id: "37b54280-9fe3-424e-b44b-000000000006", householdId: ACTOR.household, ownerUserId: ACTOR.subject,
  name: "Everyday cash", type: "checking", currency: "ZMW", balance: "913.27", initialBalance: "913.27",
  isAsset: true, isPrivate: false, isHidden: false, isArchived: false, displayOrder: 0, createdAt: UPDATED, updatedAt: UPDATED,
};
const RESERVE: Account = {
  ...CASH, id: "37b54280-9fe3-424e-b44b-000000000007", name: "Cash reserve", balance: "1742.63", initialBalance: "1742.63", displayOrder: 1,
};
const EXISTING_PURCHASE = {
  id: "37b54280-9fe3-424e-b44b-000000000008", name: "Existing groceries", type: "expense",
  date: DATE, amount: { amount: "45.50", currency: "ZMW" },
};
const json = (data: unknown, status = 200) => Response.json(data, { status });
const ok = (data: unknown) => json({ success: true, data });
const refused = (status: 403 | 404 | 503) => json({ success: false, error: {
  code: status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : "SERVICE_UNAVAILABLE",
  message: "Private receipt recovery diagnostic",
} }, status);

type Reply = () => Response | Promise<Response>;
type Write = { path: string; method: string; body: unknown; headers: Headers };

let client: QueryClient | undefined;
beforeEach(() => {
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(ACTOR));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  clearCsrfToken();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount({ receipt = () => ok(SCANNED), accounts = () => ok([CASH, RESERVE]), create, transactions = [] }: {
  receipt?: Reply; accounts?: Reply; create?: Reply; transactions?: (typeof EXISTING_PURCHASE)[];
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  const requests: string[] = [];
  const writes: Write[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method === "GET") {
      requests.push(target.pathname);
      if (target.pathname === DETAIL) return receipt();
      if (target.pathname === ACCOUNTS) return accounts();
      if (target.pathname === "/api/csrf-token") return json({ csrfToken: "fixture-csrf" });
      if (target.pathname === "/api/transactions") return json({ success: true, data: transactions, pagination: { hasNext: false } });
    } else {
      writes.push({ path: target.pathname, method, body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) });
      if (method === "POST" && target.pathname === `${DETAIL}/create-transaction` && create) return create();
    }
    throw new Error(`Unexpected request ${method} ${target.pathname}`);
  }));
  const user = userEvent.setup();
  render(<QueryClientProvider client={queryClient}>
    <ReceiptDetailModal receiptId={RECEIPT_ID} onOpenChange={() => undefined} />
  </QueryClientProvider>);
  return { queryClient, writes, user, reads: (path: string) => requests.filter(request => request === path) };
}

const amount = () => screen.findByLabelText("Total Amount", { exact: true });
const createButton = () => screen.getByRole("button", { name: "Create Transaction" });
const scanButton = () => screen.getByRole("button", { name: "Re-scan Receipt" });
const retryDetail = () => screen.getByRole("button", { name: "Retry receipt details" });
const retryAccounts = () => screen.getByRole("button", { name: "Retry accounts" });
const accountSelect = () => screen.getByRole("combobox", { name: "Account" });

function expectBlocked(name: string) {
  const action = screen.queryByRole("button", { name });
  if (action) expect(action).toBeDisabled();
}

async function openDeleteConfirmation() {
  fireEvent.click(await screen.findByRole("button", { name: "Delete Receipt" }));
  return within(await screen.findByRole("alertdialog", { name: "Delete Receipt?" }))
    .getByRole("button", { name: "Delete" });
}

it.each([
  ["HTTP 503", () => refused(503)],
  ["malformed receipt", () => ok({ id: RECEIPT_ID, ocrData: { amount: 45.5 } })],
  ["wrong receipt ID", () => ok({ ...SCANNED, id: OTHER_RECEIPT_ID, imageUrl: `/api/receipts/${OTHER_RECEIPT_ID}/ocr-image` })],
] as const)("retries the same receipt after a cold %s", async (_label, fail) => {
  const reply = vi.fn(() => ok(SCANNED)).mockImplementationOnce(fail);
  const { reads, user, writes } = mount({ receipt: reply });
  expect(await screen.findByText("Receipt details could not be loaded.")).toBeVisible();
  expect(screen.queryByText("Receipt not found", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Total Amount", { exact: true })).not.toBeInTheDocument();
  expectBlocked("Delete Receipt");
  expectBlocked("Create Transaction");
  expect(screen.queryByText("Private receipt recovery diagnostic")).not.toBeInTheDocument();
  expect(reads(DETAIL)).toEqual([DETAIL]);

  await user.click(retryDetail());
  expect(await amount()).toHaveValue(45.5);
  expect(reads(DETAIL)).toEqual([DETAIL, DETAIL]);
  expect(writes).toEqual([]);
});

it("blocks writes during a warm detail refresh and keeps the corrected draft through failure and retry", async () => {
  const refresh = Promise.withResolvers<Response>();
  const recover = Promise.withResolvers<Response>();
  const reply = vi.fn((): Response | Promise<Response> => recover.promise)
    .mockImplementationOnce(() => ok(SCANNED)).mockImplementationOnce(() => refresh.promise);
  const { queryClient, reads, user, writes } = mount({ receipt: reply });
  const corrected = await amount();
  fireEvent.change(corrected, { target: { value: "54.05" } });
  await waitFor(() => expect(createButton()).toBeEnabled());
  const save = createButton();
  const remove = screen.getByRole("button", { name: "Delete Receipt" });
  const scan = scanButton();
  expect(scan).toBeEnabled();
  const reviewForm = corrected.closest("form");
  if (!reviewForm) throw new Error("Expected the corrected amount to belong to the receipt form");
  const staleDelete = await openDeleteConfirmation();

  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.detail(RECEIPT_ID), exact: true }); });
  await waitFor(() => {
    expect(reads(DETAIL)).toEqual([DETAIL, DETAIL]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    expect(scanButton()).toBeDisabled();
  });
  expect(screen.queryByText("Receipt details could not be loaded.")).not.toBeInTheDocument();
  expectBlocked("Delete Receipt");
  expect(corrected).toHaveValue(54.05);
  expect(reviewForm).toBeInTheDocument();
  await act(async () => {
    fireEvent.submit(reviewForm);
    fireEvent.click(staleDelete);
  });
  expect(writes).toEqual([]);

  refresh.resolve(refused(503));
  expect(await screen.findByText("Receipt details could not be loaded.")).toBeVisible();
  expect(corrected).toBeInTheDocument();
  expect(corrected).toHaveValue(54.05);
  expectBlocked("Create Transaction");
  expectBlocked("Delete Receipt");
  expectBlocked("Re-scan Receipt");
  await act(async () => {
    fireEvent.click(save);
    fireEvent.click(remove);
    fireEvent.click(scan);
    fireEvent.submit(reviewForm);
  });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(writes).toEqual([]);

  await user.click(retryDetail());
  await waitFor(() => expect(reads(DETAIL)).toEqual([DETAIL, DETAIL, DETAIL]));
  expectBlocked("Create Transaction");
  recover.resolve(ok({ ...SCANNED, ocrData: { ...SCANNED.ocrData, amount: "60.00" } }));
  await waitFor(() => expect(createButton()).toBeEnabled());
  expect(await amount()).toHaveValue(54.05);
  expect(writes).toEqual([]);
});

it("withdraws a refused receipt, discards its corrected draft, and closes its pending Delete confirmation", async () => {
  const reply = vi.fn(() => ok(SCANNED)).mockImplementationOnce(() => ok(SCANNED)).mockImplementationOnce(() => refused(403));
  const { queryClient, writes } = mount({ receipt: reply });
  fireEvent.change(await amount(), { target: { value: "54.05" } });
  const staleDelete = await openDeleteConfirmation();

  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.detail(RECEIPT_ID), exact: true }); });
  await waitFor(() => expect(queryClient.getQueryState(receiptKeys.detail(RECEIPT_ID))?.status).toBe("error"));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(screen.queryByLabelText("Total Amount", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole("img", { name: /Raven Market/ })).not.toBeInTheDocument();
  expectBlocked("Delete Receipt");
  fireEvent.click(staleDelete);
  expect(writes).toEqual([]);

  act(() => { void queryClient.refetchQueries({ queryKey: receiptKeys.detail(RECEIPT_ID), exact: true }); });
  expect(await amount()).toHaveValue(45.5);
});

it("shows a missing receipt only when the detail read returns 404", async () => {
  const { writes } = mount({ receipt: () => refused(404) });
  expect(await screen.findByText("Receipt not found", { exact: true })).toBeVisible();
  expect(screen.queryByText("Receipt details could not be loaded.")).not.toBeInTheDocument();
  expectBlocked("Delete Receipt");
  expectBlocked("Create Transaction");
  expect(writes).toEqual([]);
});

it("withdraws Delete when a refresh links the receipt while confirmation is open", async () => {
  const reply = vi.fn(() => ok(LINKED)).mockImplementationOnce(() => ok(SCANNED));
  const { queryClient, writes } = mount({ receipt: reply });
  await amount();
  const staleDelete = await openDeleteConfirmation();
  act(() => { void queryClient.invalidateQueries({ queryKey: receiptKeys.detail(RECEIPT_ID), exact: true }); });

  expect(await screen.findByText("Matched", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expectBlocked("Delete Receipt");
  fireEvent.click(staleDelete);
  expect(writes).toEqual([]);
});

it("reserves the add-account empty state for a successful empty accounts result", async () => {
  const reply = vi.fn(() => ok([])).mockImplementationOnce(() => refused(503));
  const { reads, user, writes } = mount({ accounts: reply });
  expect(await screen.findByText("Accounts could not be loaded.")).toBeVisible();
  expect(screen.queryByText("No accounts available. Add an account first.")).not.toBeInTheDocument();
  expectBlocked("Create Transaction");

  await user.click(retryAccounts());
  expect(await screen.findByText("No accounts available. Add an account first.")).toBeVisible();
  expect(screen.queryByText("Accounts could not be loaded.")).not.toBeInTheDocument();
  expectBlocked("Create Transaction");
  expect(reads(ACCOUNTS)).toEqual([ACCOUNTS, ACCOUNTS]);
  expect(writes).toEqual([]);
});

it("blocks account-dependent actions during a warm refresh and only posts the correction after recovery", async () => {
  const refresh = Promise.withResolvers<Response>();
  const replies = vi.fn((): Response | Promise<Response> => ok([CASH, RESERVE]))
    .mockImplementationOnce(() => ok([CASH, RESERVE])).mockImplementationOnce(() => refresh.promise);
  let posted = false;
  const { queryClient, reads, user, writes } = mount({
    accounts: replies,
    transactions: [EXISTING_PURCHASE],
    receipt: () => ok(posted ? LINKED : SCANNED),
    create: () => {
      posted = true;
      return json({ success: true, data: { transactionId: POSTED_ID, receiptId: RECEIPT_ID } }, 201);
    },
  });
  await amount();
  await user.click(await screen.findByRole("combobox", { name: "Account" }));
  await user.click(await screen.findByRole("option", { name: /Cash reserve/ }));
  expect(accountSelect()).toHaveTextContent("Cash reserve");
  const corrected = await amount();
  fireEvent.change(corrected, { target: { value: "54.05" } });
  const reviewForm = corrected.closest("form");
  if (!reviewForm) throw new Error("Expected the corrected amount to belong to the receipt form");
  const staleCreate = createButton();
  expect(staleCreate).toBeEnabled();

  act(() => { void queryClient.invalidateQueries({ queryKey: accountKeys.list(), exact: true }); });
  await waitFor(() => {
    expect(reads(ACCOUNTS)).toEqual([ACCOUNTS, ACCOUNTS]);
    expect(accountSelect()).toBeDisabled();
    expect(createButton()).toBeDisabled();
    expect(scanButton()).toBeDisabled();
  });
  expect(screen.queryByText("Accounts could not be loaded.")).not.toBeInTheDocument();
  expect(corrected).toHaveValue(54.05);
  expect(reviewForm).toBeInTheDocument();
  await act(async () => { fireEvent.submit(reviewForm); });
  expect(writes).toEqual([]);

  const confirmation = await openDeleteConfirmation();
  expect(confirmation).toBeEnabled();
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Match Transaction" }), { button: 0 });
  const matchTab = within(await screen.findByRole("tabpanel", { name: "Match Transaction" }));
  const purchase = await matchTab.findByRole("button", { name: /^Existing groceries,/ });
  expect(purchase).toBeEnabled();
  await user.click(purchase);
  expect(matchTab.getByRole("button", { name: "Match to Selected Transaction" })).toBeEnabled();
  expect(writes).toEqual([]);
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Extracted Data" }), { button: 0 });

  refresh.resolve(refused(503));
  expect(await screen.findByText("Accounts could not be loaded.")).toBeVisible();
  expect(screen.queryByText(/913\.27|1742\.63|Everyday cash|Cash reserve/)).not.toBeInTheDocument();
  expect(screen.queryByText("No accounts available. Add an account first.")).not.toBeInTheDocument();
  expectBlocked("Create Transaction");
  await act(async () => {
    fireEvent.click(staleCreate);
    fireEvent.submit(reviewForm);
  });
  expect(writes).toEqual([]);

  await user.click(retryAccounts());
  await waitFor(() => expect(reads(ACCOUNTS)).toEqual([ACCOUNTS, ACCOUNTS, ACCOUNTS]));
  await waitFor(() => expect(accountSelect()).toHaveTextContent("Cash reserve"));
  expect(await amount()).toHaveValue(54.05);
  await user.click(createButton());
  expect(await screen.findByText("Matched", { exact: true })).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    path: `${DETAIL}/create-transaction`, method: "POST",
    body: { accountId: RESERVE.id, name: "Raven Market", amount: "54.05", date: DATE, receiptAction: "reviewed" },
  });
  expect(writes[0].headers.get("x-csrf-token")).toBe("fixture-csrf");
  expect(writes[0].headers.get("x-capital-subject")).toBe(ACTOR.subject);
  expect(writes[0].headers.get("x-capital-household")).toBe(ACTOR.household);
});

it("requires a new account choice when the selected account is missing after retry", async () => {
  const replies = vi.fn(() => ok([CASH])).mockImplementationOnce(() => ok([CASH, RESERVE]))
    .mockImplementationOnce(() => refused(503));
  const { queryClient, reads, user, writes } = mount({ accounts: replies });
  await user.click(await screen.findByRole("combobox", { name: "Account" }));
  await user.click(await screen.findByRole("option", { name: /Cash reserve/ }));
  expect(accountSelect()).toHaveTextContent("Cash reserve");

  act(() => { void queryClient.invalidateQueries({ queryKey: accountKeys.list(), exact: true }); });
  expect(await screen.findByText("Accounts could not be loaded.")).toBeVisible();
  await user.click(retryAccounts());
  await waitFor(() => expect(queryClient.getQueryData(accountKeys.list())).toEqual([CASH]));
  const select = await screen.findByRole("combobox", { name: "Account" });
  expect(select).not.toHaveTextContent("Everyday cash");
  expectBlocked("Create Transaction");
  expect(reads(ACCOUNTS)).toEqual([ACCOUNTS, ACCOUNTS, ACCOUNTS]);

  await user.click(select);
  await user.click(await screen.findByRole("option", { name: /Everyday cash/ }));
  expect(accountSelect()).toHaveTextContent("Everyday cash");
  expect(createButton()).toBeEnabled();
  expect(writes).toEqual([]);
});
