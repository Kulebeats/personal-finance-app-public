/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { transactionKeys } from "@/hooks/useTransactions";
import type { Transaction } from "@/lib/api";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import DashboardTransactionsWidget from "../DashboardTransactionsWidget";
import RecentTransactionsWidget from "../RecentTransactionsWidget";

const identity = { subject: "dashboard-transfer-reader", household: "dashboard-transfer-household" };
const timezone = "Africa/Lusaka";
const today = "2026-01-01";
const yesterday = "2025-12-31";
const counterpartIds = {
  source: "source-account-internal-id",
  destination: "destination-account-internal-id",
  link: "transfer-link-internal-id",
  hidden: "unread-counterpart-account-id",
  foreignLink: "cross-unit-transfer-link-id",
};

type WireTransaction = Omit<Transaction, "amount" | "isTransferIn" | "accountName"> & {
  amount: { amount: string; currency?: string | null };
  isTransferIn?: boolean | null;
  accountName: string;
};

function row(fields: Partial<WireTransaction> & Pick<WireTransaction, "id" | "name" | "type">): WireTransaction {
  return {
    householdId: identity.household, accountId: "current-account-internal-id", date: yesterday,
    accountName: "Current account", amount: { amount: "42.50", currency: "ZMW" },
    isPending: false, isRecurring: false, isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false,
    createdAt: "2025-12-31T12:00:00Z", updatedAt: "2025-12-31T12:00:00Z", ...fields,
  };
}

const moves = [
  { transaction: row({
    id: "in", name: "Monthly movement", type: "transfer", isTransferIn: true, accountName: "Rainy day savings",
    accountId: counterpartIds.destination, transferAccountId: counterpartIds.source, transferTransactionId: counterpartIds.link,
  }), direction: "Transfer in", amount: "K42.50", otherAccount: "Daily wallet" },
  { transaction: row({
    id: "out", name: "Monthly movement", type: "transfer", isTransferIn: false, accountName: "Daily wallet",
    accountId: counterpartIds.source, transferAccountId: counterpartIds.destination, transferTransactionId: counterpartIds.link,
  }), direction: "Transfer out", amount: "K42.50", otherAccount: "Rainy day savings" },
  { transaction: row({ id: "legacy-missing", name: "Legacy incoming credit", type: "transfer" }),
    direction: "Transfer", amount: "K42.50" },
  { transaction: row({ id: "legacy-null", name: "Legacy outgoing debit", type: "transfer", isTransferIn: null }),
    direction: "Transfer", amount: "K42.50" },
  { transaction: row({
    id: "foreign", name: "International movement", type: "transfer", isTransferIn: false, accountName: "Dollar wallet",
    amount: { amount: "19.75", currency: "USD" }, fxRate: "25.000000", currency: "USD",
    transferAccountId: counterpartIds.hidden, transferTransactionId: counterpartIds.foreignLink,
  }), direction: "Transfer out", amount: "$19.75" },
];

const ordinary = [
  { transaction: row({
    id: "payday", name: "Payday", type: "income", isTransferIn: false, date: today,
    categoryName: "Salary", amount: { amount: "100.00", currency: "ZMW" },
  }), day: "Today", amount: "+K100.00" },
  { transaction: row({
    id: "groceries", name: "Groceries", type: "expense", isTransferIn: false, categoryName: "Groceries",
    amount: { amount: "5.00", currency: "USD" }, notes: "Saved grocery receipt",
  }), day: "Yesterday", amount: "-$5.00" },
  { transaction: row({
    id: "correction", name: "Opening correction", type: "balance_adjustment", isTransferIn: false, date: "2025-12-30",
    amount: { amount: "7.00", currency: "USD" },
  }), day: "Dec 30", amount: "$7.00" },
];

const widgets = [
  { title: "Transactions", Widget: DashboardTransactionsWidget, recent: false, params: { limit: 5 } },
  { title: "Recent Transactions", Widget: RecentTransactionsWidget, recent: true, params: { limit: 5, endDate: today } },
];
type WidgetCase = (typeof widgets)[number];
type User = ReturnType<typeof userEvent.setup>;

const endpoint = "/api/transactions";
const settingsEndpoint = "/api/settings/display";
const listPath = ({ recent }: WidgetCase) => `${endpoint}?limit=5${recent ? `&endDate=${today}` : ""}`;
const request = (path: string) => ({ path, method: "GET", credentials: "include", ...identity });
let client: QueryClient | undefined;
let rootClassName: string;

beforeEach(() => {
  activateOperationLifetime(createOperationLifetime(identity));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-12-31T22:30:00Z"));
  setHouseholdCalendarTimeZone(timezone);
  rootClassName = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup({ Widget }: WidgetCase, rows: WireTransaction[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const reads: ReturnType<typeof request>[] = [];
  const list = vi.fn(async () => Response.json({
    success: true, data: rows, pagination: {
      limit: 5, offset: 0, count: rows.length, totalCount: rows.length,
      total: rows.length, page: 0, pageSize: rows.length, hasNext: false, hasPrev: false,
    },
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    reads.push({ path: url.pathname + url.search, method, credentials: init?.credentials ?? "",
      subject: headers.get("x-capital-subject") ?? "", household: headers.get("x-capital-household") ?? "" });
    if (method === "GET" && url.pathname === endpoint) return list();
    if (method === "GET" && url.pathname === settingsEndpoint) {
      return Response.json({ success: true, data: { settings: {
        userId: identity.subject, theme: "light", currency: "EUR", numberFormat: "US", dateFormat: "YYYY-MM-DD", timezone,
      } } });
    }
    throw new Error(`Unexpected dashboard fixture request ${method} ${url.pathname}`);
  });
  render(<QueryClientProvider client={queryClient}><SettingsProvider><Widget /></SettingsProvider></QueryClientProvider>);
  return { list, reads, queryClient, user: userEvent.setup() };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const recentName = (parts: string[]) => new RegExp(`^${parts.map(escape).join("\\s*")}$`);

function transactionButton(widget: WidgetCase, name: string, recentParts: string[]) {
  return screen.findByRole("button", { name: widget.recent ? recentName([name, ...recentParts])
    : `View transaction ${name}` });
}

function transferButton(widget: WidgetCase, name: string, direction: string, amount: string) {
  const directionPattern = `\\b${direction}\\b(?!\\s+(?:in|out)\\b)`;
  const amountPattern = `(?:^|[\\s,;:(])${escape(amount)}(?=$|[\\s,;:)])`;
  const accessibleName = widget.recent ? recentName([name, direction, "Yesterday", amount])
    : new RegExp(`^(?=.*${escape(name)})(?=.*${directionPattern})(?=.*${amountPattern})`);
  return screen.findByRole("button", { name: accessibleName });
}

async function closeDetails(user: User, dialog: HTMLElement) {
  await user.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Transaction Details" })).not.toBeInTheDocument());
}

function expectNoCounterpartIds() {
  for (const id of Object.values(counterpartIds)) expect(document.body.innerHTML).not.toContain(id);
}

it.each(widgets)("$title shows only the signed transfer leg's direction and native magnitude in the row and detail", async widget => {
  const { reads, user } = setup(widget, moves.map(move => move.transaction));
  for (const { transaction, direction, amount, otherAccount } of moves) {
    const button = await transferButton(widget, transaction.name, direction, amount);
    expect(within(button).getByText(transaction.name)).toBeVisible();
    expect(within(button).getByText(direction)).toBeVisible();
    expect(within(button).getByText(amount)).toBeVisible();
    if (direction === "Transfer") expect(within(button).queryByText(/Transfer (in|out)/)).not.toBeInTheDocument();
    expectNoCounterpartIds();

    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Transaction Details" });
    const details = within(dialog);
    expect(details.getByText(transaction.name)).toBeVisible();
    expect(details.getByText(direction)).toBeVisible();
    expect(details.getByText(amount)).toBeVisible();
    expect(await details.findByText(yesterday)).toBeVisible();
    expect(details.getByText(transaction.accountName)).toBeVisible();
    expect(details.getByRole("button", { name: "Edit transaction" })).toBeEnabled();
    if (otherAccount) expect(details.queryByText(otherAccount)).not.toBeInTheDocument();
    if (direction === "Transfer") expect(details.queryByText(/Transfer (in|out)/)).not.toBeInTheDocument();
    expectNoCounterpartIds();
    await closeDetails(user, dialog);
  }
  expect(reads).toHaveLength(2);
  expect(reads).toEqual(expect.arrayContaining([request(settingsEndpoint), request(listPath(widget))]));
});

it.each(widgets)("$title discloses when a legacy transfer's currency is unknown", async widget => {
  const legacy = [
    row({ id: "null-unit", name: "Legacy null unit", type: "transfer", isTransferIn: false,
      amount: { amount: "42.50", currency: null }, currency: null, transferAccountId: counterpartIds.hidden }),
    row({ id: "missing-unit", name: "Legacy missing unit", type: "transfer", isTransferIn: false,
      amount: { amount: "42.50" }, transferAccountId: counterpartIds.hidden }),
  ];
  const { reads, user } = setup(widget, legacy);
  const amount = "42.50 (currency unknown)";
  const fabricatedUnit = /(?:null|undefined|[K€$])\s*42\.50/i;
  for (const transaction of legacy) {
    const button = await transferButton(widget, transaction.name, "Transfer out", amount);
    expect(within(button).getByText(amount)).toBeVisible();
    expect(within(button).getByText("Transfer out")).toBeVisible();
    expect(button).not.toHaveAccessibleName(fabricatedUnit);
    expect(button).not.toHaveTextContent(fabricatedUnit);

    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Transaction Details" });
    expect(within(dialog).getByText(transaction.name)).toBeVisible();
    expect(within(dialog).getByText("Transfer out")).toBeVisible();
    expect(within(dialog).getByText(amount)).toBeVisible();
    expect(dialog).not.toHaveTextContent(fabricatedUnit);
    expectNoCounterpartIds();
    await closeDetails(user, dialog);
  }
  expect(reads).toHaveLength(2);
  expect(reads).toEqual(expect.arrayContaining([request(settingsEndpoint), request(listPath(widget))]));
});

it.each(widgets)("$title preserves ordinary rows and keeps an opened detail during a list refusal", async widget => {
  const { list, reads, queryClient, user } = setup(widget, ordinary.map(example => example.transaction));
  for (const { transaction, day, amount } of ordinary) {
    const button = await transactionButton(widget, transaction.name, [day, transaction.categoryName ?? "Uncategorized", amount]);
    expect(within(button).getByText(amount)).toBeVisible();
    expect(within(button).queryByText(/^Transfer/)).not.toBeInTheDocument();
  }

  const adjustment = await transactionButton(widget, "Opening correction", ["Dec 30", "Uncategorized", "$7.00"]);
  await user.click(adjustment);
  const adjustmentDialog = await screen.findByRole("dialog", { name: "Transaction Details" });
  expect(within(adjustmentDialog).getByText(/Change it by adjusting the account's balance/)).toBeVisible();
  expect(within(adjustmentDialog).queryByRole("button", { name: "Edit transaction" })).not.toBeInTheDocument();
  await closeDetails(user, adjustmentDialog);

  const expense = await transactionButton(widget, "Groceries", ["Yesterday", "Groceries", "-$5.00"]);
  await user.click(expense);
  const expenseDialog = await screen.findByRole("dialog", { name: "Transaction Details" });
  const details = within(expenseDialog);
  expect(details.getByText("-$5.00")).toBeVisible();
  expect(details.getByText("Saved grocery receipt")).toBeVisible();
  expect(details.queryByText(/^Transfer/)).not.toBeInTheDocument();

  list.mockResolvedValueOnce(Response.json({ success: false, error: { message: "Fixture list unavailable" } }, { status: 503 }));
  const key = transactionKeys.list(widget.params);
  await act(async () => { await queryClient.invalidateQueries({ queryKey: key, exact: true }); });
  expect(queryClient.getQueryState(key)?.status).toBe("error");
  expect(screen.getByRole("dialog", { name: "Transaction Details" })).toBe(expenseDialog);
  expect(details.getByText("Saved grocery receipt")).toBeVisible();
  expect(details.getByRole("button", { name: "Edit transaction" })).toBeEnabled();
  await closeDetails(user, expenseDialog);
  expect(screen.getByRole("alert")).toHaveTextContent("Unable to load transactions");
  expect(reads.filter(read => read.path === listPath(widget))).toEqual([request(listPath(widget)), request(listPath(widget))]);
  expect(reads).toContainEqual(request(settingsEndpoint));
  expect(reads).toHaveLength(3);
});
