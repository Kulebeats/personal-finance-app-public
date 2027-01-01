import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionStatus } from "@shared/session-status";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { accountKeys } from "@/hooks/useAccounts";
import { grzKeys, type GrzBond, type GrzBondPayment } from "@/hooks/useGrzSecurities";
import type { Account } from "@/lib/api";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { clearCsrfToken } from "@/lib/csrf";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime,
} from "@/lib/operation-lifetime";
import { BondScheduleDialog } from "../BondScheduleDialog";

type Ready = Extract<SessionStatus, { state: "ready" }>;
type Role = Ready["household"]["role"];
const session = vi.hoisted(() => ({ current: null as {
  status: Ready; lifetime: { key: string; operation: OperationLifetime; client: QueryClient };
} | null }));
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => session.current }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

const subject = "11111111-1111-4111-8111-111111111111";
const otherSubject = "11111111-1111-4111-8111-111111111112";
const household = "22222222-2222-4222-8222-222222222222";
const csrfToken = "synthetic-pay-token";
const money = (amount: string) => ({ amount, currency: "ZMW" });
const couponA: GrzBondPayment = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", paymentDate: "2026-11-11", paymentType: "coupon",
  grossAmount: money("100.00"), withholdingTax: money("15.00"), netAmount: money("85.00"),
  status: "scheduled", actualPaymentDate: null,
};
const couponB: GrzBondPayment = {
  ...couponA, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", paymentDate: "2026-05-11",
};
const paid: GrzBondPayment = {
  ...couponA, id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", paymentDate: "2025-11-11",
  status: "paid", actualPaymentDate: "2025-11-12",
};
const paidReply = { ...couponA, status: "paid", actualPaymentDate: "2026-11-11",
  incomeTransactionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };
const issue: GrzBond = {
  id: "44444444-4444-4444-8444-444444444444", bondName: "Lusaka holding", isin: "ZM0000000001",
  tenorYears: 4, faceValue: money("1000.00"), purchasePrice: money("990.00"), purchaseDate: "2025-05-11",
  purchaseYield: null, couponRate: "0.10", couponFrequency: 2, maturityDate: "2029-05-11",
  status: "active", createdAt: "2025-05-11",
};
const rowA = /Nov 11, 2026/;
const rowB = /May 11, 2026/;
const cash: Account = {
  id: "55555555-5555-4555-8555-555555555555", householdId: household, name: "Kwacha cash", type: "checking",
  currency: "ZMW", balance: "0.00", initialBalance: "0.00", isAsset: true, isPrivate: false, ownerUserId: null,
  isHidden: false, isArchived: false, displayOrder: 0, createdAt: "2025-05-11", updatedAt: "2026-11-11",
};
const savings: Account = {
  ...cash, id: "55555555-5555-4555-8555-555555555556", name: "Kwacha savings", type: "savings", balance: "9007199254740.93",
};
const dollars: Account = {
  ...cash, id: "55555555-5555-4555-8555-555555555557", name: "Dollar cash", currency: "USD", balance: "8.00",
};

const envelope = (data: unknown) => Response.json({ success: true, data });
type CouponPost = { path: string; body: unknown; subject: string | null; household: string | null;
  csrf: string | null; credentials: RequestCredentials | undefined };

let documentClass: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-10T22:30:00Z"));
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  documentClass = document.documentElement.className;
  clearCsrfToken();
  toast.mockReset();
});

afterEach(() => {
  cleanup();
  session.current?.lifetime.client.clear();
  retireOperationLifetime();
  session.current = null;
  clearCsrfToken();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = documentClass;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(role: Role = "member", payments = [couponA, paid, couponB]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  function signIn(id: string, currentRole: Role = role) {
    const operation = createOperationLifetime({ subject: id, household });
    activateOperationLifetime(operation);
    session.current = {
      status: { state: "ready", subject: { id, displayName: "Synthetic member", email: "grz@example.invalid" },
        household: { id: household, role: currentRole } },
      lifetime: { key: `${id}:${operation.id}`, operation, client },
    };
  }
  signIn(subject);
  const bond = { ...issue, accountId: cash.id, payments: payments.map(payment => ({ ...payment })) };
  const accounts = vi.fn(async () => envelope([cash, savings, dollars]));
  const token = vi.fn(async () => Response.json({ csrfToken }));
  const post = vi.fn(async (_request: CouponPost) => envelope(paidReply));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    if (method === "GET" && path === "/api/accounts") return accounts();
    if (method === "GET" && path === "/api/csrf-token") return token();
    if (method === "GET" && path === "/api/settings/display") {
      return envelope({ settings: { userId: session.current?.status.subject.id, currency: "USD", numberFormat: "EU",
        theme: "light", timezone: "UTC" } });
    }
    if (method === "POST" && /^\/api\/grz\/payments\/[^/]+\/pay$/.test(path)) {
      const headers = new Headers(init?.headers);
      return post({ path, body: JSON.parse(String(init?.body)), subject: headers.get("x-capital-subject"),
        household: headers.get("x-capital-household"), csrf: headers.get("x-csrf-token"), credentials: init?.credentials });
    }
    throw new Error(`Unexpected coupon fixture request ${method} ${path}`);
  });
  const onOpenChange = vi.fn();
  const tree = (open = true, currentBond: GrzBond = bond) => (
    <QueryClientProvider client={client}><SettingsProvider>
      <BondScheduleDialog open={open} bond={currentBond} onOpenChange={onOpenChange} />
    </SettingsProvider></QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, tree, client, accounts, post, token, bond, signIn, onOpenChange, user: userEvent.setup() };
}

const chooser = () => screen.getByRole("combobox", { name: "Account" });
const confirm = () => screen.getByRole("button", { name: "Confirm Income" });
const markPaid = (row: RegExp) => within(screen.getByRole("row", { name: row })).getByRole("button", { name: "Mark Paid" });
type User = ReturnType<typeof userEvent.setup>;
async function pick(user: User, name: RegExp) {
  await user.click(await screen.findByRole("combobox", { name: "Account" }));
  await user.click(await screen.findByRole("option", { name }));
}

it("clears a cancelled coupon choice before another installment and a reopened schedule", async () => {
  const { user, post, bond, rerender, tree } = setup();
  await user.click(markPaid(rowA));
  await pick(user, /Kwacha cash/);
  expect(confirm()).toBeEnabled();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm Income" })).not.toBeInTheDocument());
  await user.click(markPaid(rowB));
  expect(chooser()).toHaveTextContent("Select account");
  expect(confirm()).toBeDisabled();
  await pick(user, /Kwacha savings/);

  rerender(tree(false));
  rerender(tree(true));
  await user.click(markPaid(rowB));
  expect(chooser()).toHaveTextContent("Select account");
  expect(confirm()).toBeDisabled();
  expect(bond.payments.map(row => row.id)).toEqual([couponA.id, paid.id, couponB.id]);
  expect(post).not.toHaveBeenCalled();
});

it("requires a fresh choice if the selected account disappears and later comes back", async () => {
  const { user, accounts, client, post } = setup();
  await user.click(markPaid(rowA));
  await pick(user, /Kwacha cash/);
  accounts.mockResolvedValueOnce(envelope([savings, dollars]));
  const refresh = () => client.invalidateQueries({ queryKey: accountKeys.lists() });
  await act(async () => { await refresh(); });
  expect(confirm()).toBeDisabled();
  expect(chooser()).toHaveTextContent("Select account");

  await act(async () => { await refresh(); });
  expect(confirm()).toBeDisabled();
  await pick(user, /Kwacha savings/);
  expect(confirm()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});

it("withdraws cached choices on account refusal and retries the account read only", async () => {
  const { user, accounts, client, post } = setup();
  await user.click(markPaid(rowA));
  await pick(user, /Kwacha cash/);
  accounts.mockResolvedValueOnce(Response.json({ success: false,
    error: { code: "FORBIDDEN", message: "private account read diagnostic" } }, { status: 403 }));
  await act(async () => { await client.invalidateQueries({ queryKey: accountKeys.lists() }); });
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByText("private account read diagnostic")).not.toBeInTheDocument();
  expect(screen.queryByText(/Kwacha cash/)).not.toBeInTheDocument();
  expect(confirm()).toBeDisabled();
  await user.click(retry);
  await waitFor(() => expect(chooser()).toBeEnabled());
  expect(accounts).toHaveBeenCalledTimes(3);
  expect(chooser()).toHaveTextContent("Select account");
  expect(confirm()).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});

it("withholds destinations while loading and excludes an account from another household", async () => {
  const { user, accounts, post } = setup();
  const reply = Promise.withResolvers<Response>();
  const otherHousehold = { ...savings, name: "Unrelated account", householdId: "other-household" };
  accounts.mockReturnValueOnce(reply.promise);
  await user.click(markPaid(rowA));
  expect(await screen.findByRole("status")).toHaveTextContent("Loading accounts");
  expect(confirm()).toBeDisabled();
  expect(screen.queryByRole("combobox", { name: "Account" })).not.toBeInTheDocument();
  await act(async () => reply.resolve(envelope([dollars, otherHousehold])));
  expect(await screen.findByText("No eligible ZMW accounts found.")).toBeVisible();
  await user.click(chooser());
  expect(screen.queryByRole("option", { name: /Unrelated account/ })).not.toBeInTheDocument();
  expect(screen.getByRole("option", { name: /Dollar cash/ })).toHaveAttribute("aria-disabled", "true");
  expect(post).not.toHaveBeenCalled();
});

it("keeps exact native balances, with zero selectable and the USD destination visible but disabled", async () => {
  const { user, post } = setup("admin", [{ ...couponA,
    grossAmount: money("9007199254740.93"), withholdingTax: money("0.00"), netAmount: money("9007199254740.93"),
  }]);
  await waitFor(() => expect(screen.getAllByText("K9.007.199.254.740,93")).toHaveLength(2));
  await user.click(markPaid(rowA));
  expect(screen.getByText(/only.*ZMW|ZMW.*only/i)).toBeVisible();
  await user.click(await screen.findByRole("combobox", { name: "Account" }));
  expect(screen.getByRole("option", { name: /Kwacha cash.*K0,00/ })).toBeVisible();
  expect(screen.getByRole("option", { name: /Kwacha savings.*K9\.007\.199\.254\.740,93/ })).toBeVisible();
  const usd = screen.getByRole("option", { name: /Dollar cash.*\$8,00/ });
  expect(usd).toBeVisible();
  expect(usd).toHaveAttribute("aria-disabled", "true");
  await user.click(screen.getByRole("option", { name: /Kwacha cash/ }));
  expect(confirm()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});

it.each([
  { kind: "posting with recorded withholding", withholdingTax: couponA.withholdingTax },
  { kind: "reconciling already posted income", withholdingTax: null },
])("sends one signed coupon POST and preserves the next draft when $kind", async ({ withholdingTax }) => {
  const { user, post, onOpenChange } = setup("member", [{ ...couponA, withholdingTax }, couponB]);
  const reply = Promise.withResolvers<Response>();
  post.mockReturnValueOnce(reply.promise);
  await user.click(markPaid(rowA));
  if (withholdingTax === null) expect(screen.getByText(/Select the original account to reconcile/)).toBeVisible();
  await pick(user, /Kwacha cash/);
  const button = confirm();
  act(() => { button.click(); button.click(); });
  await waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(post.mock.calls[0][0]).toEqual({ path: `/api/grz/payments/${couponA.id}/pay`, body: { accountId: cash.id },
    subject, household, csrf: csrfToken, credentials: "include" });

  await user.keyboard("{Escape}");
  await user.click(markPaid(rowB));
  await pick(user, /Kwacha savings/);
  await act(async () => reply.resolve(envelope({ ...paidReply, withholdingTax })));
  expect(chooser()).toHaveTextContent(savings.name);
  expect(confirm()).toBeEnabled();
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
  expect(post).toHaveBeenCalledOnce();
});

it("retires the selected destination when terms, bond, or signed lifetime change", async () => {
  const { user, post, client, bond, rerender, tree, signIn } = setup("owner");
  const cacheBond = (item: GrzBond) => client.setQueryData(grzKeys.bonds(), { items: [item], policy: null });
  cacheBond(bond);
  await user.click(markPaid(rowA));
  await pick(user, /Kwacha cash/);
  const changed = { ...bond, payments: [{ ...couponA, withholdingTax: money("16.00"), netAmount: money("84.00") }] };
  act(() => { cacheBond(changed); });
  expect(screen.queryByRole("button", { name: "Confirm Income" })).not.toBeInTheDocument();
  rerender(tree(true, changed));
  await user.click(markPaid(rowA));
  await pick(user, /Kwacha savings/);

  const another = { ...changed, id: "44444444-4444-4444-8444-444444444445", bondName: "Replacement holding" };
  act(() => { cacheBond(another); });
  rerender(tree(true, another));
  if (!screen.queryByRole("button", { name: "Confirm Income" })) await user.click(markPaid(rowA));
  expect(confirm()).toBeDisabled();
  await pick(user, /Kwacha savings/);
  act(() => signIn(otherSubject));
  rerender(tree(true, another));
  if (!screen.queryByRole("button", { name: "Confirm Income" })) await user.click(markPaid(rowA));
  expect(confirm()).toBeDisabled();
  expect(chooser()).toHaveTextContent("Select account");
  expect(post).not.toHaveBeenCalled();
});

it.each([
  { phase: "first token", refused: false, attempts: 0 },
  { phase: "replacement token after CSRF refusal", refused: true, attempts: 1 },
])("does not send a coupon with withdrawn consent after the $phase arrives", async ({ refused, attempts }) => {
  const { user, accounts, client, post, token, rerender, tree } = setup();
  const reply = Promise.withResolvers<Response>();
  if (refused) {
    token.mockResolvedValueOnce(Response.json({ csrfToken }));
    post.mockResolvedValueOnce(Response.json({ success: false, error: { code: "CSRF_INVALID" } }, { status: 403 }));
  }
  token.mockReturnValueOnce(reply.promise);
  try {
    await user.click(markPaid(rowA));
    await pick(user, /Kwacha cash/);
    await user.click(confirm());
    await waitFor(() => expect(token).toHaveBeenCalledTimes(attempts + 1));
    expect(post).toHaveBeenCalledTimes(attempts);

    if (refused) {
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ body: { accountId: cash.id }, csrf: csrfToken }));
      rerender(tree(false));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    } else {
      accounts.mockResolvedValueOnce(envelope([savings, dollars]));
      await act(async () => { await client.invalidateQueries({ queryKey: accountKeys.lists() }); });
      await waitFor(() => expect(chooser()).toHaveTextContent("Select account"));
    }

    await act(async () => reply.resolve(Response.json({ csrfToken: "replacement-token" })));
    await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe("error"));
    expect(post).toHaveBeenCalledTimes(attempts);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Payment Recorded" }));
  } finally {
    reply.resolve(Response.json({ csrfToken: "replacement-token" }));
  }
});

it.each([
  { scenario: "read-only member", role: "view_only", coupon: couponA, row: rowA },
  { scenario: "professional", role: "professional", coupon: couponA, row: rowA },
  { scenario: "future household day", role: "member", coupon: { ...couponA, paymentDate: "2026-11-12" }, row: /Nov 12, 2026/ },
  { scenario: "wrong withholding currency", role: "member",
    coupon: { ...couponA, withholdingTax: { amount: "15.00", currency: "USD" } }, row: rowA },
  { scenario: "inconsistent net", role: "member", coupon: { ...couponA, netAmount: money("84.99") }, row: rowA },
] satisfies Array<{ scenario: string; role: Role; coupon: GrzBondPayment; row: RegExp }>)(
  "prevents a coupon submission for $scenario", ({ role, coupon, row }) => {
    const { post } = setup(role, [coupon]);
    const button = within(screen.getByRole("row", { name: row })).queryByRole("button", { name: "Mark Paid" });
    if (role === "view_only" || role === "professional") expect(button).not.toBeInTheDocument();
    else expect(button).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Confirm Income" })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  },
);
