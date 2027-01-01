import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionStatus } from "@shared/session-status";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { accountKeys } from "@/hooks/useAccounts";
import type { GrzBond } from "@/hooks/useGrzSecurities";
import { transactionKeys } from "@/hooks/useTransactions";
import type { Account, Transaction } from "@/lib/api";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { clearCsrfToken } from "@/lib/csrf";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime,
} from "@/lib/operation-lifetime";
import { BondScheduleDialog } from "../BondScheduleDialog";

const session = vi.hoisted(() => ({ current: null as {
  status: Extract<SessionStatus, { state: "ready" }>;
  lifetime: { key: string; operation: OperationLifetime; client: QueryClient };
} | null }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => session.current }));

const subject = "11111111-1111-4111-8111-111111111111";
const household = "22222222-2222-4222-8222-222222222222";
const paymentId = "33333333-3333-4333-8333-333333333333";
const csrfToken = "synthetic-principal-token";
const currency = "ZMW";
const date = "2026-02-04";
const amount = "990.00";
const fees = "10.00";
const money = (value: string) => ({ amount: value, currency });
const bond: GrzBond = {
  id: "44444444-4444-4444-8444-444444444444", bondName: "Synthetic maturity", isin: "ZM0000000001",
  tenorYears: 2, faceValue: money("1000.00"), purchasePrice: money("950.00"), purchaseDate: "2024-02-04",
  purchaseYield: null, couponRate: "0.10", couponFrequency: 2, maturityDate: date, status: "active", createdAt: "2024-02-04",
  payments: [{ id: paymentId, paymentDate: date, paymentType: "principal", status: "scheduled", actualPaymentDate: null,
    grossAmount: money("1000.00"), withholdingTax: money("0.00"), netAmount: money("1000.00") }],
};
const cash: Account = {
  id: "55555555-5555-4555-8555-555555555555", householdId: household, name: "Kwacha cash", type: "checking",
  currency, balance: "1500.00", initialBalance: "510.00", isAsset: true, isPrivate: false,
  isArchived: false, isHidden: false, displayOrder: 0, createdAt: date, updatedAt: date,
};
const dollars: Account = {
  ...cash, id: "66666666-6666-4666-8666-666666666666", name: "Dollar cash", currency: "USD",
};
const receipt: Transaction = {
  id: "77777777-7777-4777-8777-777777777777", householdId: household, accountId: cash.id, name: "Booked bank receipt",
  type: "income", date, amount: money(amount), currency, status: "cleared", isPending: false, isRecurring: false,
  isPrivate: false, isExcludedFromReports: false, isExcludedFromBudget: false, createdAt: date, updatedAt: date,
};
const otherCashId = "88888888-8888-4888-8888-888888888888";
const accountsPath = "/api/accounts";
const postPath = `/api/grz/payments/${paymentId}/pay`;
const receiptKey = (offset = 0) => transactionKeys.list({
  accountId: cash.id, type: "income", startDate: date, endDate: date, limit: 50, offset,
});
const receiptPath = (offset = 0) =>
  `/api/transactions?limit=50${offset ? `&offset=${offset}` : ""}&accountId=${cash.id}&type=income&startDate=${date}&endDate=${date}`;
const signed = { subject, household, credentials: "include" };
const envelope = (data: unknown) => Response.json({ success: true, data });
const diagnostic = "private upstream failure detail";
const refusal = () => Response.json({ success: false, error: { code: "FORBIDDEN", message: diagnostic } }, { status: 403 });
const ledgerPage = (data: Transaction[], offset = 0, total = data.length) => Response.json({ success: true, data, pagination: {
  offset, limit: 50, count: data.length, totalCount: total, total, page: offset / 50 + 1, pageSize: 50,
  hasNext: offset + data.length < total, hasPrev: offset > 0,
} });

let wasOnline: boolean;
let documentClass: string;
beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-02-03T22:30:00Z"));
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  documentClass = document.documentElement.className;
  clearCsrfToken();
});

afterEach(() => {
  cleanup();
  session.current?.lifetime.client.clear();
  retireOperationLifetime();
  session.current = null;
  onlineManager.setOnline(wasOnline);
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = documentClass;
  clearCsrfToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Read = { path: string; subject: string | null; household: string | null; credentials?: RequestCredentials };
type Posting = Read & { csrf: string | null; body: { operationId: string; receiptTransactionId?: string } };

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const operation = createOperationLifetime({ subject, household });
  activateOperationLifetime(operation);
  session.current = {
    status: { state: "ready", subject: { id: subject, displayName: "Synthetic owner", email: "grz@example.invalid" },
      household: { id: household, role: "owner" } },
    lifetime: { key: "signed-principal-reader", operation, client },
  };
  const accounts = vi.fn(async (_request: Read) => envelope([cash, dollars]));
  const receipts = vi.fn(async (_request: Read) => ledgerPage([receipt]));
  const tokens = vi.fn(async () => Response.json({ csrfToken }));
  const post = vi.fn(async ({ body }: Posting) => envelope({ id: paymentId, status: "paid", settlement: {
    operationId: body.operationId, status: "confirmed", pendingReason: null, cashTransactionId: body.receiptTransactionId ?? otherCashId,
  } }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const request = { path: url.pathname + url.search, credentials: init?.credentials,
      subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") };
    if (method === "GET" && url.pathname === accountsPath) return accounts(request);
    if (method === "GET" && url.pathname === "/api/transactions") return receipts(request);
    if (method === "GET" && url.pathname === "/api/csrf-token") return tokens();
    if (method === "GET" && url.pathname === "/api/settings/display") return envelope({ settings: {
      userId: subject, currency: "USD", numberFormat: "US", timezone: "UTC", theme: "light",
    } });
    if (method === "POST" && url.pathname === postPath) {
      return post({ ...request, csrf: headers.get("x-csrf-token"), body: JSON.parse(String(init?.body)) });
    }
    throw new Error(`Unexpected principal fixture request ${method} ${url.pathname}`);
  });
  render(<QueryClientProvider client={client}><SettingsProvider>
    <BondScheduleDialog bond={bond} open onOpenChange={vi.fn()} />
  </SettingsProvider></QueryClientProvider>);
  return { client, accounts, receipts, tokens, post, user: userEvent.setup() };
}

type Fixture = ReturnType<typeof setup>;
const accountField = () => screen.getByLabelText("Receiving account");
const receiptField = () => screen.getByLabelText("Matching income receipt");
const confirm = () => screen.getByRole("button", { name: "Confirm principal repayment" });
const accountOption = () => screen.findByRole("option", { name: cash.name });
const receiptOption = () => screen.findByRole("option", { name: /Booked bank receipt/ });

function fillDetails() {
  fireEvent.change(screen.getByLabelText("Receipt date"), { target: { value: date } });
  fireEvent.change(screen.getByLabelText("Cash received (ZMW)"), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText("Redemption fees (ZMW)"), { target: { value: fees } });
}

async function openExisting({ user }: Fixture) {
  await user.click(screen.getByRole("button", { name: "Record principal" }));
  await accountOption();
  await user.selectOptions(accountField(), cash.id);
  fillDetails();
  await user.selectOptions(screen.getByLabelText("Cash entry"), "existing");
}

async function pickReceipt({ user }: Fixture) {
  await receiptOption();
  await user.selectOptions(receiptField(), receipt.id);
  expect(confirm()).toBeEnabled();
}

function expectNoSubmission({ client, tokens, post }: Fixture, priorSubmissions = 0) {
  const button = confirm();
  expect(button).toBeDisabled();
  const form = button.closest("form");
  if (!form) throw new Error("Principal form disappeared");
  fireEvent.submit(form);
  expect(client.getMutationCache().getAll()).toHaveLength(priorSubmissions);
  expect(tokens).toHaveBeenCalledTimes(priorSubmissions);
  expect(post).toHaveBeenCalledTimes(priorSubmissions);
}

function expectReceiptDraft() {
  expect(screen.getByLabelText("Receipt date")).toHaveValue(date);
  expect(screen.getByLabelText("Cash received (ZMW)")).toHaveValue(amount);
  expect(screen.getByLabelText("Redemption fees (ZMW)")).toHaveValue(fees);
}

async function submitAndCheck({ user, post }: Fixture, linkReceipt: boolean) {
  await user.click(confirm());
  expect(await screen.findByText("Principal repayment recorded.")).toBeVisible();
  expect(post.mock.calls).toEqual([[{
    path: postPath, ...signed, csrf: csrfToken, body: { operationId: expect.any(String), accountId: cash.id,
      date, receiptConfirmed: true, receivedAmount: money(amount), fees: money(fees),
      ...(linkReceipt ? { receiptTransactionId: receipt.id } : {}) },
  }]]);
}

it("withdraws a selected account and dependent match through a failed read and held retry", async () => {
  const fixture = setup();
  const { client, accounts, user } = fixture;
  await openExisting(fixture);
  await pickReceipt(fixture);
  const retryReply = Promise.withResolvers<Response>();
  accounts.mockResolvedValueOnce(refusal()).mockReturnValueOnce(retryReply.promise);
  try {
    await act(async () => { await client.invalidateQueries({ queryKey: accountKeys.list(), exact: true }); });
    const retry = await screen.findByRole("button", { name: /retry.*account/i });
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load receiving accounts");
    expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
    expect(accountField()).toBeDisabled();
    expect(receiptField()).toBeDisabled();
    expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Booked bank receipt/ })).not.toBeInTheDocument();
    expectNoSubmission(fixture);
    await user.click(retry);
    await waitFor(() => expect(accounts.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ path: accountsPath, ...signed }])));
    expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument();
    expectNoSubmission(fixture);

    await act(async () => retryReply.resolve(envelope([cash, dollars])));
    await accountOption();
    expect(accountField()).toHaveValue("");
    expectReceiptDraft();
    expectNoSubmission(fixture);
    await user.selectOptions(accountField(), cash.id);
    await receiptOption();
    expect(receiptField()).toHaveValue("");
    await pickReceipt(fixture);
    await submitAndCheck(fixture, true);
  } finally {
    retryReply.resolve(envelope([cash, dollars]));
  }
});

it("retires a warm receipt during a paused refresh and requires a fresh pick after retrying its refusal", async () => {
  const fixture = setup();
  const { client, receipts, user } = fixture;
  await openExisting(fixture);
  await pickReceipt(fixture);
  const retryReply = Promise.withResolvers<Response>();
  receipts.mockResolvedValueOnce(refusal()).mockReturnValueOnce(retryReply.promise);
  try {
    await act(async () => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey: receiptKey(), exact: true });
    });
    await waitFor(() => expect(client.getQueryState(receiptKey())?.fetchStatus).toBe("paused"));
    expect(receipts).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("option", { name: /Booked bank receipt/ })).not.toBeInTheDocument());
    expect(screen.getByText(/offline|waiting for connection|reconnect/i)).toBeVisible();
    expectNoSubmission(fixture);

    await act(async () => { onlineManager.setOnline(true); });
    const retry = await screen.findByRole("button", { name: /retry.*receipt/i });
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load matching receipts");
    expect(receiptField()).toBeDisabled();
    await user.click(retry);
    await waitFor(() => expect(receipts.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ path: receiptPath(), ...signed }])));
    expect(screen.queryByRole("option", { name: /Booked bank receipt/ })).not.toBeInTheDocument();
    expectNoSubmission(fixture);

    await act(async () => retryReply.resolve(ledgerPage([receipt])));
    await receiptOption();
    expect(accountField()).toHaveValue(cash.id);
    expect(receiptField()).toHaveValue("");
    expectReceiptDraft();
    expectNoSubmission(fixture);
    await pickReceipt(fixture);
    await submitAndCheck(fixture, true);
  } finally {
    retryReply.resolve(ledgerPage([receipt]));
  }
});

it("recovers a paused then refused first account read without requiring receipt search for new cash", async () => {
  act(() => onlineManager.setOnline(false));
  const fixture = setup();
  const { accounts, client, receipts, user } = fixture;
  accounts.mockResolvedValueOnce(refusal());
  await user.click(screen.getByRole("button", { name: "Record principal" }));
  fillDetails();
  await user.selectOptions(screen.getByLabelText("Cash entry"), "new");
  await waitFor(() => expect(client.getQueryState(accountKeys.list())?.fetchStatus).toBe("paused"));
  expect(accounts).not.toHaveBeenCalled();
  expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument();
  expectNoSubmission(fixture);
  await act(async () => { onlineManager.setOnline(true); });
  await user.click(await screen.findByRole("button", { name: /retry.*account/i }));
  await accountOption();
  expect(screen.queryByRole("option", { name: dollars.name })).not.toBeInTheDocument();
  expect(accounts.mock.calls).toEqual([[{ path: accountsPath, ...signed }], [{ path: accountsPath, ...signed }]]);
  await user.selectOptions(accountField(), cash.id);
  await submitAndCheck(fixture, false);
  expect(receipts).not.toHaveBeenCalled();
});

it.each([
  { reason: "disappears", rows: [dollars] },
  { reason: "is archived", rows: [{ ...cash, isArchived: true }] },
  { reason: "becomes a liability", rows: [{ ...cash, isAsset: false }] },
])("requires a fresh selection when an account $reason and later returns with the same ID", async ({ rows }) => {
  const fixture = setup();
  const { accounts, client } = fixture;
  await openExisting(fixture);
  await pickReceipt(fixture);
  const refresh = () => client.invalidateQueries({ queryKey: accountKeys.list(), exact: true });
  accounts.mockResolvedValueOnce(envelope(rows));
  await act(async () => { await refresh(); });
  await waitFor(() => expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument());
  expectNoSubmission(fixture);
  await act(async () => { await refresh(); });
  await accountOption();
  expect(accountField()).toHaveValue("");
  expect(screen.queryByRole("option", { name: /Booked bank receipt/ })).not.toBeInTheDocument();
  expectNoSubmission(fixture);
});

it("requires both choices again when reviewing new terms after an account disappeared during a pending attempt", async () => {
  const fixture = setup();
  const { accounts, client, post, user } = fixture;
  post.mockImplementationOnce(async ({ body }) => Response.json({ success: true, data: {
    id: paymentId, status: "scheduled", settlement: { operationId: body.operationId, status: "pending",
      pendingReason: "basis_unavailable", cashTransactionId: null },
  } }, { status: 202 }));
  await openExisting(fixture);
  await pickReceipt(fixture);
  await user.click(confirm());
  expect(await screen.findByRole("button", { name: "Review new terms" })).toBeEnabled();
  expect(screen.getByText("Link the previously selected receipt.")).toBeVisible();
  expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: postPath, ...signed,
    body: expect.objectContaining({ accountId: cash.id, receiptTransactionId: receipt.id }) }));

  const refresh = () => client.invalidateQueries({ queryKey: accountKeys.list(), exact: true });
  accounts.mockResolvedValueOnce(envelope([dollars]));
  await act(async () => { await refresh(); });
  expect(client.getQueryData(accountKeys.list())).toEqual([dollars]);
  await act(async () => { await refresh(); });
  expect(client.getQueryData(accountKeys.list())).toEqual([cash, dollars]);
  expect(screen.getByRole("button", { name: "Retry original receipt" })).toBeVisible();
  expect(post).toHaveBeenCalledOnce();

  await user.click(screen.getByRole("button", { name: "Review new terms" }));
  await accountOption();
  expect(accountField()).toHaveValue("");
  expect(receiptField()).toHaveValue("");
  expect(screen.getByLabelText("Cash entry")).toHaveValue("existing");
  expectReceiptDraft();
  expectNoSubmission(fixture, 1);
  await user.selectOptions(accountField(), cash.id);
  await receiptOption();
  expect(receiptField()).toHaveValue("");
  expectNoSubmission(fixture, 1);
  await pickReceipt(fixture);
  expect(post).toHaveBeenCalledOnce();
});

it("retries the first receipt search, pages through booked matches, and drops an income item that becomes pending", async () => {
  const fixture = setup();
  const { client, receipts, user } = fixture;
  const nonmatches = Array.from({ length: 50 }, (_, index): Transaction => ({ ...receipt,
    id: `99999999-9999-4999-8999-${String(index).padStart(12, "0")}`, name: `Other income ${index}`,
    amount: index === 0 ? receipt.amount : money("12.00"), isPending: index === 0,
    status: index === 0 ? "pending" : "cleared",
  }));
  receipts.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(ledgerPage(nonmatches, 0, 51))
    .mockResolvedValueOnce(ledgerPage([receipt], 50, 51));
  await openExisting(fixture);
  const retry = await screen.findByRole("button", { name: /retry.*receipt/i });
  expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
  expectNoSubmission(fixture);
  await user.click(retry);
  const next = await screen.findByRole("button", { name: "Next receipts" });
  expect(screen.queryByRole("option", { name: /Other income/ })).not.toBeInTheDocument();
  expectNoSubmission(fixture);
  await user.click(next);
  expect(await screen.findByRole("button", { name: "Previous receipts" })).toBeVisible();
  await pickReceipt(fixture);

  receipts.mockResolvedValueOnce(ledgerPage([{ ...receipt, isPending: true, status: "pending" }], 50, 51));
  await act(async () => { await client.invalidateQueries({ queryKey: receiptKey(50), exact: true }); });
  await waitFor(() => expect(screen.queryByRole("option", { name: /Booked bank receipt/ })).not.toBeInTheDocument());
  expect(receiptField()).toHaveValue("");
  expectNoSubmission(fixture);
  expect(receipts.mock.calls).toEqual([0, 0, 50, 50].map(offset => [{ path: receiptPath(offset), ...signed }]));
});
