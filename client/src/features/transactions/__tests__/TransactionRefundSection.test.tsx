/** FIN-06: linking a refund to its original expense from the transaction panel. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "@/lib/api";
import { TransactionRefundSection } from "../components/TransactionRefundSection";

const api = vi.hoisted(() => ({ call: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, apiCall: api.call, transactionsApi: { ...actual.transactionsApi, list: api.list } };
});

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const transaction = (state: Partial<Transaction>): Transaction => ({
  id: "refund-1", householdId: "household-1", accountId: "account-1", date: "2026-10-12", name: "Store refund",
  amount: zmw("25.00"), type: "income", isPending: false, status: "cleared", isRecurring: false, isExcludedFromReports: false,
  isExcludedFromBudget: false, isPrivate: false, createdAt: "2026-10-12T00:00:00Z", updatedAt: "2026-10-12T00:00:00Z", ...state,
});
const expense = (state: Partial<Transaction>) => transaction({ id: "expense-1", name: "Kitchen shop", type: "expense",
  date: "2026-09-10", amount: zmw("100.00"), ...state });
const original = { id: "expense-1", name: "Kitchen shop", date: "2026-09-10", amount: zmw("100.00") };
const refund = { id: "refund-1", name: "Store refund", date: "2026-10-12", amount: zmw("25.00") };
const failure = (code: string, status: number) => Object.assign(new Error("Server text that must stay hidden"), { code, status });

/** Answers GET with the current links, and lets each test decide what a write does to them. */
let links: { original: typeof original | null; refunds: Array<typeof refund> };
let write: (endpoint: string, options: RequestInit) => void;
let client: QueryClient;

function show(row: Transaction) {
  return render(<QueryClientProvider client={client}><TransactionRefundSection transaction={row} /></QueryClientProvider>);
}
const writes = () => api.call.mock.calls.filter(([, options]) => options?.method);

beforeEach(() => {
  links = { original: null, refunds: [] };
  write = () => {};
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.call.mockReset().mockImplementation(async (endpoint: string, options?: RequestInit) => {
    if (options?.method) write(endpoint, options);
    return { success: true, data: links };
  });
  api.list.mockReset().mockResolvedValue({ transactions: [expense({})], pagination: {} });
});
afterEach(cleanup);

describe("TransactionRefundSection", () => {
  it("links an income row to the expense the user picks, then shows it", async () => {
    write = () => { links = { original, refunds: [] }; };
    const invalidate = vi.spyOn(client, "invalidateQueries");
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Link to an expense" }));
    await userEvent.type(screen.getByLabelText("Find the original expense"), "kitchen");
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ type: "expense", search: "kitchen" })));
    await userEvent.click(await screen.findByRole("button", { name: /Kitchen shop.*100/ }));

    expect(await screen.findByRole("button", { name: "Unlink refund from Kitchen shop" })).toBeInTheDocument();
    expect(writes()).toEqual([["/transactions/refund-1/refund-of", { method: "PUT", body: JSON.stringify({ originalTransactionId: "expense-1" }) }]]);
    expect(screen.queryByLabelText("Find the original expense")).not.toBeInTheDocument();
    for (const queryKey of [["transactions", "refunds"], ["budgets"], ["reports", "cashflow"]]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
  });

  it("unlinks a refund from the income row", async () => {
    links = { original, refunds: [] };
    write = () => { links = { original: null, refunds: [] }; };
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund from Kitchen shop" }));
    expect(await screen.findByRole("button", { name: "Link to an expense" })).toBeInTheDocument();
    expect(writes()).toEqual([["/transactions/refund-1/refund-of", { method: "DELETE" }]]);
  });

  it("lists an expense's refunds and unlinks the chosen one", async () => {
    links = { original: null, refunds: [refund, { ...refund, id: "refund-2", name: "Second refund" }] };
    show(expense({}));
    const list = await screen.findByRole("list", { name: "Linked refunds" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    await userEvent.click(within(list).getByRole("button", { name: "Unlink refund Second refund" }));
    await waitFor(() => expect(writes()).toEqual([["/transactions/refund-2/refund-of", { method: "DELETE" }]]));
  });

  it("keeps keyboard focus in the section when an expense's last refund is unlinked", async () => {
    links = { original: null, refunds: [refund] };
    write = () => { links = { original: null, refunds: [] }; };
    show(expense({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund Store refund" }));
    expect(await screen.findByText("No refunds are linked.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Refunds" })).toHaveFocus());
  });

  it("offers only posted expenses the server could accept", async () => {
    api.list.mockResolvedValue({ transactions: [
      expense({}), expense({ id: "usd", name: "Other currency", amount: { amount: "100.00", currency: "USD" } }),
      expense({ id: "pending", name: "Pending expense", isPending: true }), expense({ id: "held", name: "Held expense", status: "pending" }),
      expense({ id: "private", name: "Private expense", isPrivate: true }), expense({ id: "small", name: "Smaller expense", amount: zmw("24.99") }),
      expense({ id: "exact", name: "Exact expense", amount: zmw("25.00") }),
    ], pagination: {} });
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Link to an expense" }));
    const list = await screen.findByRole("list", { name: "Matching expenses" });
    expect(within(list).getAllByRole("button").map(button => button.textContent)).toEqual([
      expect.stringContaining("Kitchen shop"), expect.stringContaining("Exact expense")]);
  });

  it("says so when no expense matches", async () => {
    api.list.mockResolvedValue({ transactions: [], pagination: {} });
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Link to an expense" }));
    expect(await screen.findByText(/No matching expense/)).toBeInTheDocument();
  });

  it("explains a refusal in its own words and keeps the picker open", async () => {
    write = () => { throw failure("REFUND_EXCEEDS_ORIGINAL", 409); };
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Link to an expense" }));
    await userEvent.click(await screen.findByRole("button", { name: /Kitchen shop/ }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Linked refunds can't add up to more than the original expense.");
    expect(alert).not.toHaveTextContent("Server text");
    expect(screen.getByLabelText("Find the original expense")).toBeInTheDocument();
  });

  it("offers a retry when the links cannot be read, instead of claiming there are none", async () => {
    api.call.mockRejectedValueOnce(failure("INTERNAL_ERROR", 500));
    show(transaction({}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details could not be loaded");
    expect(screen.queryByRole("button", { name: "Link to an expense" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Link to an expense" })).toBeInTheDocument();
  });

  it.each([
    ["a transfer", transaction({ type: "transfer" })],
    ["a pending income row", transaction({ isPending: true })],
  ])("asks for nothing on %s", (_name, row) => {
    const { container } = show(row);
    expect(container).toBeEmptyDOMElement();
    expect(api.call).not.toHaveBeenCalled();
  });

  it("adds nothing to an expense without refunds", async () => {
    const { container } = show(expense({}));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(api.call).toHaveBeenCalledOnce();
    expect(container).toBeEmptyDOMElement();
  });
});
