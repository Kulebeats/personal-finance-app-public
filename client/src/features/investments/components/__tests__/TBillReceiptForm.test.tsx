import { webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionStatus } from "@shared/session-status";
import { accountKeys } from "@/hooks/useAccounts";
import type { GrzTBill } from "@/hooks/useGrzSecurities";
import type { Account } from "@/lib/api";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { clearCsrfToken } from "@/lib/csrf";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime,
} from "@/lib/operation-lifetime";
import { TBillReceiptAction } from "../TBillReceiptForm";

type Ready = Extract<SessionStatus, { state: "ready" }>;
const { session, toast } = vi.hoisted(() => ({ session: { current: null as {
  status: Ready; lifetime: { key: string; operation: OperationLifetime; client: QueryClient };
} | null }, toast: vi.fn() }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => session.current }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

const subject = "11111111-1111-4111-8111-111111111111";
const household = "22222222-2222-4222-8222-222222222222";
const receiptDate = "2026-10-02";
const token = "fixture-receipt-token";
const money = (amount: string) => ({ amount, currency: "ZMW" });
const cash: Account = {
  id: "33333333-3333-4333-8333-333333333333", householdId: household, name: "Kwacha cash", type: "checking",
  currency: "ZMW", balance: "0.00", initialBalance: "0.00", isAsset: true, isPrivate: false, ownerUserId: null,
  isHidden: false, isArchived: false, displayOrder: 0, createdAt: "2025-10-01", updatedAt: "2025-10-01",
};
const savings: Account = {
  ...cash, id: "44444444-4444-4444-8444-444444444444", name: "ZMW savings", type: "savings",
};
const dollars: Account = {
  ...cash, id: "55555555-5555-4555-8555-555555555555", name: "Dollar cash", currency: "USD",
};
const bill: GrzTBill = {
  id: "66666666-6666-4666-8666-666666666666", accountId: cash.id, tbillName: "Due bill", isin: null, tenorDays: 364,
  faceValue: money("10000.00"), purchasePrice: money("8000.00"), purchaseDate: "2025-10-01", purchaseYield: null,
  discountAmount: money("2000.00"), maturityDate: "2026-10-01", status: "awaiting_receipt", createdAt: "2025-10-01",
  maturityWithholdingTax: money("300.00"), maturityNetProceeds: money("9700.00"),
};
const atFace: GrzTBill = { ...bill, purchasePrice: bill.faceValue, discountAmount: money("0.00"),
  maturityWithholdingTax: money("0.00"), maturityNetProceeds: bill.faceValue };
const path = `/api/grz/tbills/${bill.id}/confirm-receipt`;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const envelope = (data: unknown) => Response.json({ success: true, data });
const forbidden = () => Response.json({ success: false, error: { code: "FORBIDDEN", message: "Internal account detail" } }, {
  status: 403,
});
type Body = { operationId: string; accountId: string; date: string;
  receiptConfirmed: true; receivedAmount: ReturnType<typeof money> };
type Read = { path: string; subject: string | null; household: string | null; credentials?: RequestCredentials };
type Write = Read & { csrf: string | null; body: Body };

function settled(tbill: GrzTBill, body: Body) {
  return { ...tbill, householdId: household, status: "matured" as const, settlementOperationId: body.operationId,
    settlementRequestDigest: "a".repeat(64), settlementReceiptDate: body.date,
    settlementCashTransactionId: "77777777-7777-4777-8777-777777777777",
    maturityInvestmentTxId: "88888888-8888-4888-8888-888888888888",
    maturityIncomeTxId: tbill.purchasePrice.amount === tbill.maturityNetProceeds?.amount
      ? null : "99999999-9999-4999-8999-999999999999" };
}

let wasOnline: boolean;
beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  toast.mockReset();
  clearCsrfToken();
  vi.stubGlobal("crypto", webcrypto);
  vi.useFakeTimers({ toFake: ["Date"] });
  // 23:30 UTC on 21 November is 01:30 on 22 November in Lusaka.
  vi.setSystemTime(new Date("2026-11-21T23:30:00Z"));
  setHouseholdCalendarTimeZone("Africa/Lusaka");
});

afterEach(() => {
  cleanup();
  session.current?.lifetime.client.clear();
  retireOperationLifetime();
  session.current = null;
  onlineManager.setOnline(wasOnline);
  clearCsrfToken();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setHouseholdCalendarTimeZone(null);
});

function setup(tbill = bill, role: Ready["household"]["role"] = "member") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const operation = createOperationLifetime({ subject, household });
  activateOperationLifetime(operation);
  session.current = {
    status: { state: "ready", subject: { id: subject, displayName: "Receipt editor", email: "bills@example.invalid" },
      household: { id: household, role } },
    lifetime: { key: "signed-tbill-receipt", operation, client },
  };
  const accounts = vi.fn(async (_request: Read) => envelope([cash, savings, dollars]));
  const csrf = vi.fn(async () => Response.json({ csrfToken: token }));
  const post = vi.fn(async ({ body }: Write) => envelope(settled(tbill, body)));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const read = { path: url.pathname + url.search, credentials: init?.credentials,
      subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") };
    if (method === "GET" && url.pathname === "/api/accounts") return accounts(read);
    if (method === "GET" && url.pathname === "/api/csrf-token") return csrf();
    if (method === "POST" && url.pathname === path) {
      return post({ ...read, csrf: headers.get("x-csrf-token"), body: JSON.parse(String(init?.body)) });
    }
    throw new Error(`Unexpected receipt fixture request ${method} ${url.pathname}`);
  });
  const tree = (current = tbill) => (
    <QueryClientProvider client={client}><TBillReceiptAction tbill={current} /></QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, tree, client, accounts, post, csrf, user: userEvent.setup() };
}

type Fixture = ReturnType<typeof setup>;
const receiving = () => screen.getByLabelText("Receiving account");
const bankDate = () => screen.getByLabelText("Date the bank credited it");
const credit = () => screen.getByRole("checkbox", { name: /The bank credited ZMW/ });
const submitButton = () => screen.getAllByRole("button", { name: "Confirm receipt" })
  .find(button => button.getAttribute("type") === "submit")!;
const changeDate = (date = receiptDate) => fireEvent.change(bankDate(), { target: { value: date } });

async function open({ user }: Fixture) {
  await user.click(screen.getByRole("button", { name: "Confirm receipt" }));
  expect(await screen.findByRole("option", { name: cash.name })).toBeInTheDocument();
  await waitFor(() => expect(receiving()).toHaveValue(cash.id));
}

async function fill(fixture: Fixture) {
  await open(fixture);
  changeDate();
  await fixture.user.click(credit());
  expect(submitButton()).toBeEnabled();
}

function expectSignedPost({ post }: Fixture, receivedAmount = money("9700.00"), accountId = cash.id, date = receiptDate) {
  expect(post.mock.calls).toEqual([[{ path, subject, household, credentials: "include", csrf: token,
    body: { operationId: expect.stringMatching(uuid), accountId, date, receiptConfirmed: true, receivedAmount },
  }]]);
}

async function expectBlocked({ client, csrf, post }: Fixture) {
  const submit = submitButton();
  expect(submit).toBeDisabled();
  const form = submit.closest("form");
  if (!form) throw new Error("Missing T-bill receipt form");
  await act(async () => { fireEvent.submit(form); });
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(csrf).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
}

const refreshAccounts = (client: QueryClient) => client.invalidateQueries({ queryKey: accountKeys.list(), exact: true });

it("R1-04: lets a Lusaka member pick today's household date just after local midnight", async () => {
  const fixture = setup();
  await open(fixture);
  expect(bankDate()).toHaveAttribute("max", "2026-11-22");
  changeDate("2026-11-22");
  await fixture.user.click(credit());
  await fixture.user.click(submitButton());
  expect(await screen.findByText("T-bill receipt recorded.")).toHaveAttribute("role", "status");
  expectSignedPost(fixture, money("9700.00"), cash.id, "2026-11-22");
});

it("A-36: warns importers of the double count and confirms exactly face less withholding", async () => {
  const fixture = setup();
  await open(fixture);
  expect(screen.getByText(/Expected bank credit: ZMW 9700.00/)).toBeVisible();
  expect(screen.getByRole("note")).toHaveTextContent("If you import bank statements, skip this credit's line there, or you will count it twice.");
  expect(screen.getByRole("option", { name: "Kwacha cash" })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "Dollar cash" })).not.toBeInTheDocument();
  changeDate();
  await fixture.user.click(credit());
  await fixture.user.click(submitButton());
  expect(await screen.findByText("T-bill receipt recorded.")).toHaveAttribute("role", "status");
  expectSignedPost(fixture);
});

it("A-36: offers no confirmation to a view-only member or for a bill that is not due", () => {
  const { rerender, tree } = setup(bill, "view_only");
  expect(screen.queryByRole("button", { name: "Confirm receipt" })).not.toBeInTheDocument();
  session.current!.status.household.role = "member";
  rerender(tree({ ...bill, status: "active", maturityNetProceeds: undefined, maturityWithholdingTax: undefined }));
  expect(screen.queryByRole("button", { name: "Confirm receipt" })).not.toBeInTheDocument();
});

it.each(["refused", "paused"] as const)("withholds the selected account when its refresh is %s", async (phase) => {
  const fixture = setup();
  const { accounts, client, user } = fixture;
  await fill(fixture);
  const retryReply = Promise.withResolvers<Response>();
  if (phase === "refused") accounts.mockResolvedValueOnce(forbidden());
  accounts.mockReturnValueOnce(retryReply.promise);
  try {
    if (phase === "paused") {
      await act(async () => { onlineManager.setOnline(false); void refreshAccounts(client); });
      await waitFor(() => expect(client.getQueryState(accountKeys.list())?.fetchStatus).toBe("paused"));
      expect(accounts).toHaveBeenCalledOnce();
    } else {
      await act(async () => { await refreshAccounts(client); });
      await screen.findByRole("button", { name: /retry|try again/i });
      expect(screen.queryByText("Internal account detail")).not.toBeInTheDocument();
    }
    await waitFor(() => expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument());
    await expectBlocked(fixture);

    if (phase === "paused") await act(async () => { onlineManager.setOnline(true); });
    else await user.click(screen.getByRole("button", { name: /retry|try again/i }));
    const calls = phase === "paused" ? 2 : 3;
    await waitFor(() => expect(accounts.mock.calls).toEqual(Array.from({ length: calls }, () => [{
      path: "/api/accounts", subject, household, credentials: "include",
    }])));
    expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument();
    await expectBlocked(fixture);

    await act(async () => retryReply.resolve(envelope([cash, savings, dollars])));
    await screen.findByRole("option", { name: cash.name });
    expect(receiving()).toHaveValue("");
    expect(bankDate()).toHaveValue(receiptDate);
    expect(credit()).not.toBeChecked();
    await user.selectOptions(receiving(), savings.id);
    await expectBlocked(fixture);
    await user.click(credit());
    await user.click(submitButton());
    expect(await screen.findByText("T-bill receipt recorded.")).toBeVisible();
    expectSignedPost(fixture, money("9700.00"), savings.id);
  } finally {
    retryReply.resolve(envelope([cash, savings, dollars]));
  }
});

it.each([
  { kind: "disappears", rows: [savings] },
  { kind: "becomes archived", rows: [{ ...cash, isArchived: true }, savings] },
  { kind: "becomes a liability", rows: [{ ...cash, isAsset: false }, savings] },
])("does not reuse a receiving account that $kind and returns with the same ID", async ({ rows }) => {
  const fixture = setup();
  const { accounts, client, user } = fixture;
  await fill(fixture);
  accounts.mockResolvedValueOnce(envelope(rows));
  await act(async () => { await refreshAccounts(client); });
  await waitFor(() => expect(screen.queryByRole("option", { name: cash.name })).not.toBeInTheDocument());
  await expectBlocked(fixture);
  await act(async () => { await refreshAccounts(client); });
  await screen.findByRole("option", { name: cash.name });
  expect(receiving()).toHaveValue("");
  expect(credit()).not.toBeChecked();
  await user.selectOptions(receiving(), cash.id);
  await expectBlocked(fixture);
});

it("requires renewed confirmation when the date, account or booked proceeds change", async () => {
  const fixture = setup();
  const { rerender, tree, user } = fixture;
  await fill(fixture);
  changeDate("2026-10-03");
  expect(credit()).not.toBeChecked();
  await expectBlocked(fixture);
  await user.click(credit());
  expect(submitButton()).toBeEnabled();
  await user.selectOptions(receiving(), savings.id);
  expect(credit()).not.toBeChecked();
  await expectBlocked(fixture);
  await user.click(credit());
  expect(submitButton()).toBeEnabled();
  const changed = { ...bill, maturityWithholdingTax: money("302.00"), maturityNetProceeds: money("9698.00") };
  rerender(tree(changed));
  expect(await screen.findByRole("checkbox", { name: "The bank credited ZMW 9698.00" })).not.toBeChecked();
  await expectBlocked(fixture);
});

it.each(["2026-09-30", "2026-11-23"])("rejects receipt day %s even if the form is submitted directly", async (date) => {
  const fixture = setup();
  await fill(fixture);
  changeDate(date);
  await fixture.user.click(credit());
  await expectBlocked(fixture);
});

it.each([
  { problem: "missing withholding", changes: { maturityWithholdingTax: null } },
  { problem: "invalid withholding", changes: { maturityWithholdingTax: money("3oops") } },
  { problem: "wrong net currency", changes: { maturityNetProceeds: { amount: "9700.00", currency: "USD" } } },
  { problem: "contradictory proceeds", changes: { maturityNetProceeds: money("9700.01") } },
  { problem: "negative interest", changes: { purchasePrice: money("9800.00") } },
] satisfies Array<{ problem: string; changes: Partial<GrzTBill> }>)("withholds confirmation with $problem", async ({ changes }) => {
  const invalid = { ...bill, ...changes };
  const fixture = setup(invalid);
  const { rerender, tree } = fixture;
  expect(screen.getByText("Receipt amounts unavailable")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Confirm receipt" })).not.toBeInTheDocument();

  rerender(tree(bill));
  await fill(fixture);
  const openForm = submitButton().closest("form");
  rerender(tree(invalid));
  expect(await screen.findByText(/booked receipt amounts are unavailable/i)).toBeVisible();
  expect(submitButton().closest("form")).toBe(openForm);
  expect(bankDate()).toHaveValue(receiptDate);
  expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  expect(screen.queryByText(/Expected bank credit/)).not.toBeInTheDocument();
  await expectBlocked(fixture);
});

it("accepts an exact face-value receipt with no income transaction", async () => {
  const fixture = setup(atFace);
  await fill(fixture);
  expect(screen.getByText(/Expected bank credit: ZMW 10000.00/)).toBeVisible();
  await fixture.user.click(submitButton());
  expect(await screen.findByText("T-bill receipt recorded.")).toBeVisible();
  expectSignedPost(fixture, money("10000.00"));
  expect(toast).toHaveBeenCalledWith({ title: "T-bill receipt recorded" });
});

it("confirms a booked fractional split without rounding the credit or the returned principal", async () => {
  const fractional = { ...bill, faceValue: money("100.00"), purchasePrice: money("99.90"), discountAmount: money("0.10"),
    maturityWithholdingTax: money("0.02"), maturityNetProceeds: money("99.98") };
  const fixture = setup(fractional);
  await fill(fixture);
  expect(screen.getByText(/Expected bank credit: ZMW 99.98/)).toBeVisible();
  expect(screen.getByText(/ZMW 99.90 returns as principal/)).toBeVisible();
  await fixture.user.click(submitButton());
  expect(await screen.findByText("T-bill receipt recorded.")).toBeVisible();
  expectSignedPost(fixture, money("99.98"));
});

type Settled = ReturnType<typeof settled>;
it.each([
  { problem: "only id and status", change: (row: Settled) => ({ id: row.id, status: row.status }) },
  { problem: "an unmatched operation", change: (row: Settled) => ({ ...row, settlementOperationId: cash.id }) },
  { problem: "the wrong receipt date", change: (row: Settled) => ({ ...row, settlementReceiptDate: "2026-10-03" }) },
  { problem: "an unmatched credit", change: (row: Settled) => ({ ...row, maturityNetProceeds: money("9700.01") }) },
  { problem: "no cash transaction", change: (row: Settled) => ({ ...row, settlementCashTransactionId: null }) },
  { problem: "no income transaction for positive interest", change: (row: Settled) => ({ ...row, maturityIncomeTxId: null }) },
])("keeps the operation for a 200 acknowledgment with $problem", async ({ change }) => {
  const fixture = setup();
  fixture.post.mockImplementationOnce(async ({ body }) => envelope(change(settled(bill, body))));
  await fill(fixture);
  await fixture.user.click(submitButton());
  expect(await screen.findByText(/the receipt could not be verified/i)).toHaveAttribute("role", "alert");
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry original receipt" })).toBeEnabled());
  expect(toast).not.toHaveBeenCalledWith({ title: "T-bill receipt recorded" });
  expect(screen.queryByText("T-bill receipt recorded.")).not.toBeInTheDocument();
  expectSignedPost(fixture);
});

it("can replay the identical request after a lost acknowledgment and remount on the matured bill", async () => {
  const fixture = setup();
  const { user, post, unmount, tree } = fixture;
  post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await fill(fixture);
  await user.click(submitButton());
  expect(await screen.findByRole("alert")).toBeVisible();
  expectSignedPost(fixture);
  const original = post.mock.calls[0][0];

  unmount();
  render(tree(settled(bill, original.body)));
  await user.click(screen.getByRole("button", { name: "Review receipt" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry original receipt" })).toBeEnabled());
  expect(post).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Retry original receipt" }));
  expect(await screen.findByText("T-bill receipt recorded.")).toBeVisible();
  expect(post.mock.calls).toEqual([[original], [original]]);
});

it.each([
  { stage: "first token", previousRequests: 0 },
  { stage: "replacement token after CSRF refusal", previousRequests: 1 },
])("stops a post after the receiving account is withdrawn during the $stage", async ({ previousRequests }) => {
  const fixture = setup();
  const { client, accounts, csrf, post, user } = fixture;
  const tokenReply = Promise.withResolvers<Response>();
  if (previousRequests) {
    csrf.mockResolvedValueOnce(Response.json({ csrfToken: token }));
    post.mockResolvedValueOnce(Response.json({ success: false, error: { code: "CSRF_INVALID" } }, { status: 403 }));
  }
  csrf.mockReturnValueOnce(tokenReply.promise);
  try {
    await fill(fixture);
    await user.click(submitButton());
    await waitFor(() => expect(csrf).toHaveBeenCalledTimes(previousRequests + 1));
    expect(post).toHaveBeenCalledTimes(previousRequests);
    accounts.mockResolvedValueOnce(envelope([savings, dollars]));
    await act(async () => { await refreshAccounts(client); });
    expect(client.getQueryData(accountKeys.list())).toEqual([savings, dollars]);
    await act(async () => tokenReply.resolve(Response.json({ csrfToken: token })));
    expect(await screen.findByText(/the receipt was not sent/i)).toBeVisible();
    expect(post).toHaveBeenCalledTimes(previousRequests);
    expect(receiving()).toHaveValue("");
    expect(toast).not.toHaveBeenCalledWith({ title: "T-bill receipt recorded" });
  } finally {
    tokenReply.resolve(Response.json({ csrfToken: token }));
  }
});
