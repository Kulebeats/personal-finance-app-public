/** FIN-06: linking a refund to its original expense from the transaction panel. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Transaction } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { TransactionRefundSection } from "../components/TransactionRefundSection";

const api = vi.hoisted(() => ({ call: vi.fn(), list: vi.fn(), accounts: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, apiCall: api.call, transactionsApi: { ...actual.transactionsApi, list: api.list },
    accountsApi: { ...actual.accountsApi, list: api.accounts } };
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

const page = (...transactions: Transaction[]) => ({ transactions, pagination: {} });
const REFUSALS = [[401, "UNAUTHORIZED"], [403, "FORBIDDEN"], [404, "NOT_FOUND"]] as const;
const outage = () => failure("INTERNAL_ERROR", 503);

type Links = { original: typeof original | null; refunds: Array<typeof refund> };
const unlinked: Links = { original: null, refunds: [] };
/** Answers GET with the current links, and lets each test decide what a write does to them. */
let links: Links;
let readLinks: (endpoint: string) => Promise<Links>;
let write: () => void | Promise<void>;
/** A write answers with the refund's own links, which are not those of an open expense. */
let writeReply: Links | undefined;
let client: QueryClient;

function show(...rows: Transaction[]) {
  return render(<QueryClientProvider client={client}>
    {rows.map(row => <TransactionRefundSection key={row.id} transaction={row} />)}
  </QueryClientProvider>);
}
/** What a focus change or another screen's save does: every transaction read runs again. */
const refetch = () => act(() => client.invalidateQueries({ queryKey: ["transactions"] }));
const openPicker = async () => {
  const start = await screen.findByRole("button", { name: "Link to an expense" });
  await waitFor(() => expect(start).toBeEnabled());
  await userEvent.click(start);
};
/** Picks the offered expense; the write then waits until the returned function lets it succeed. */
async function holdLink() {
  let succeed = () => {};
  write = () => new Promise<void>(resolve => { succeed = resolve; });
  await pickExpense();
  await waitFor(() => expect(writes()).toHaveLength(1));
  return async () => {
    writeReply = { original, refunds: [] };
    const calls = api.call.mock.calls.length;
    await act(async () => { succeed(); });
    // Its own refresh follows, whether or not the reply was shown.
    await waitFor(() => expect(api.call.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(client.isFetching()).toBe(0));
  };
}
async function pickExpense() {
  await openPicker();
  const match = await screen.findByRole("button", { name: /Kitchen shop/ });
  await waitFor(() => expect(match).toBeEnabled());
  await userEvent.click(match);
}
const writes = () => api.call.mock.calls.filter(([, options]) => options?.method);

beforeEach(() => {
  links = unlinked;
  readLinks = async () => links;
  write = () => {};
  writeReply = undefined;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.call.mockReset().mockImplementation(async (endpoint: string, options?: RequestInit) => {
    if (!options?.method) return { success: true, data: await readLinks(endpoint) };
    await write();
    return { success: true, data: writeReply ?? links };
  });
  api.list.mockReset().mockResolvedValue(page(expense({})));
  api.accounts.mockReset().mockResolvedValue([]);
});
afterEach(() => { cleanup(); retireOperationLifetime(); });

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
    write = () => { links = unlinked; };
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund from Kitchen shop" }));
    expect(await screen.findByRole("button", { name: "Link to an expense" })).toBeInTheDocument();
    expect(writes()).toEqual([["/transactions/refund-1/refund-of/expense-1", { method: "DELETE" }]]);
  });

  it("names the expense it showed when unlinking, and then shows a newer link that stayed", async () => {
    links = { original, refunds: [] };
    write = () => { links = { original: { ...original, id: "expense-2", name: "Newer shop" }, refunds: [] }; };
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund from Kitchen shop" }));
    expect(await screen.findByRole("button", { name: "Unlink refund from Newer shop" })).toBeInTheDocument();
    expect(writes()).toEqual([["/transactions/refund-1/refund-of/expense-1", { method: "DELETE" }]]);
  });

  it("lists an expense's refunds and unlinks the chosen one", async () => {
    links = { original: null, refunds: [refund, { ...refund, id: "refund-2", name: "Second refund" }] };
    show(expense({}));
    const list = await screen.findByRole("list", { name: "Linked refunds" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    await userEvent.click(within(list).getByRole("button", { name: "Unlink refund Second refund" }));
    await waitFor(() => expect(writes()).toEqual([["/transactions/refund-2/refund-of/expense-1", { method: "DELETE" }]]));
  });

  it("drops an unlinked refund even when the list cannot be read again", async () => {
    links = { original: null, refunds: [refund, { ...refund, id: "refund-2", name: "Second refund" }] };
    writeReply = unlinked;
    write = () => { readLinks = async () => { throw outage(); }; };
    show(expense({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund Second refund" }));
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(screen.getByText("Store refund")).toBeInTheDocument();
    expect(screen.queryByText("Second refund")).not.toBeInTheDocument();
  });

  it("keeps keyboard focus in the section when an expense's last refund is unlinked", async () => {
    links = { original: null, refunds: [refund] };
    write = () => { links = unlinked; };
    show(expense({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund Store refund" }));
    expect(await screen.findByText("No refunds are linked.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Refunds" })).toHaveFocus());
  });

  it("offers only posted expenses the server could accept", async () => {
    api.list.mockResolvedValue({ transactions: [
      expense({}), expense({ id: "usd", name: "Other currency", amount: { amount: "100.00", currency: "USD" } }),
      expense({ id: "pending", name: "Pending expense", isPending: true }), expense({ id: "held", name: "Held expense", status: "pending" }),
      expense({ id: "small", name: "Smaller expense", amount: zmw("24.99") }),
      expense({ id: "exact", name: "Exact expense", amount: zmw("25.00") }),
    ], pagination: {} });
    show(transaction({}));
    await userEvent.click(await screen.findByRole("button", { name: "Link to an expense" }));
    const list = await screen.findByRole("list", { name: "Matching expenses" });
    expect(within(list).getAllByRole("button").map(button => button.textContent)).toEqual([
      expect.stringContaining("Kitchen shop"), expect.stringContaining("Exact expense")]);
  });

  it.each<[string, Partial<Transaction>, string[]]>([
    ["a private refund", { isPrivate: true }, ["Private row", "On a private account", "On an unknown account"]],
    ["a refund on a private account", { accountId: "private-account" }, ["Private row", "On a private account", "On an unknown account"]],
    ["a shared refund", {}, ["Shared expense", "On an unknown account"]],
  ])("pairs %s with expenses the same members can see", async (_name, state, offered) => {
    const accounts: Array<Pick<Account, "id" | "isPrivate">> = [
      { id: "account-1", isPrivate: false }, { id: "private-account", isPrivate: true }];
    api.accounts.mockResolvedValue(accounts);
    api.list.mockResolvedValue(page(
      expense({ id: "shared", name: "Shared expense" }), expense({ id: "row", name: "Private row", isPrivate: true }),
      expense({ id: "account", name: "On a private account", accountId: "private-account" }),
      // The server still decides; the picker must not hide what it cannot judge.
      expense({ id: "unknown", name: "On an unknown account", accountId: "archived-account" }),
    ));
    show(transaction(state));
    await openPicker();
    const names = () => within(screen.getByRole("list", { name: "Matching expenses" })).getAllByRole("button")
      .map(button => button.textContent);
    await waitFor(() => expect(names()).toEqual(offered.map(name => expect.stringContaining(name))));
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

  it.each(REFUSALS)("withdraws the shown links at once on a %s, until a read succeeds again", async (status, code) => {
    links = { original: null, refunds: [refund] };
    show(expense({}));
    expect(await screen.findByText("Store refund")).toBeInTheDocument();

    readLinks = async () => { throw failure(code, status); };
    await refetch();
    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details aren't available");
    expect(screen.queryByText("Store refund")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Unlink/ })).not.toBeInTheDocument();

    // A network failure proves nothing about access, so it must not bring the rows back.
    readLinks = async () => { throw outage(); };
    const reads = api.call.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.call.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText("Store refund")).not.toBeInTheDocument();

    readLinks = async () => links;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Store refund")).toBeInTheDocument();
  });

  it.each(REFUSALS)("withdraws the shown refund when unlinking it is refused with a %s and the next read fails", async (status, code) => {
    links = { original: null, refunds: [refund] };
    write = () => { readLinks = async () => { throw outage(); }; throw failure(code, status); };
    show(expense({}));
    expect(await screen.findByText(/25\.00/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Unlink refund Store refund" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details aren't available");
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText("Store refund")).not.toBeInTheDocument();
    expect(screen.queryByText(/25\.00/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Unlink/ })).not.toBeInTheDocument();

    readLinks = async () => ({ original: null, refunds: [{ ...refund, id: "refund-2", name: "Second refund" }] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Second refund")).toBeInTheDocument();
    expect(screen.queryByText("Store refund")).not.toBeInTheDocument();
  });

  it.each<[string, () => Error]>([
    ["a conflict", () => failure("CONFLICT", 409)], ["invalid input", () => failure("VALIDATION_ERROR", 400)],
    ["an outage", outage], ["a lost connection", () => new TypeError("Failed to fetch")],
  ])("keeps the shown refund when unlinking it fails with %s", async (_name, error) => {
    links = { original: null, refunds: [refund] };
    write = () => { readLinks = async () => { throw outage(); }; throw error(); };
    show(expense({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund Store refund" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(screen.getByText("Store refund")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlink refund Store refund" })).toBeEnabled();
  });

  it("forgets the refused refund in every cached panel, and leaves an unrelated one alone", async () => {
    const other = { ...refund, id: "refund-9", name: "Unrelated refund" };
    readLinks = async endpoint => ({ original: null, refunds: [endpoint.includes("expense-3") ? other : refund] });
    // Opened before the refund moved to the first expense, so its cached list still names it.
    const earlier = show(expense({ id: "expense-2" }));
    expect(await screen.findByText("Store refund")).toBeInTheDocument();
    earlier.unmount();

    write = () => { readLinks = async () => { throw outage(); }; throw failure("NOT_FOUND", 404); };
    const open = show(expense({}), expense({ id: "expense-3" }));
    expect(await screen.findByText("Unrelated refund")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund Store refund" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details aren't available");
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(screen.getByText("Unrelated refund")).toBeInTheDocument();
    open.unmount();

    show(expense({ id: "expense-2" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details could not be loaded");
    expect(screen.queryByText("Store refund")).not.toBeInTheDocument();
  });

  it("forgets the refused expense in every search when linking to it is refused", async () => {
    show(transaction({}));
    await openPicker();
    expect(await screen.findByRole("button", { name: /Kitchen shop/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Find the original expense"), "k");
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "k" })));
    const match = await screen.findByRole("button", { name: /Kitchen shop/ });
    await waitFor(() => expect(match).toBeEnabled());

    write = () => {
      readLinks = async () => { throw outage(); };
      api.list.mockRejectedValue(outage());
      throw failure("NOT_FOUND", 404);
    };
    await userEvent.click(match);
    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details aren't available");
    expect(screen.queryByRole("button", { name: /Kitchen shop/ })).not.toBeInTheDocument();

    // The picker comes back with an empty search, which was cached before the refusal.
    readLinks = async () => links;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Expenses could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Kitchen shop/ })).not.toBeInTheDocument();
  });

  it("does not let a read that began before the refusal bring the refund back", async () => {
    links = { original: null, refunds: [refund] };
    show(expense({}));
    const unlink = await screen.findByRole("button", { name: "Unlink refund Store refund" });
    let settle = (_answer: Links) => {};
    readLinks = () => new Promise(resolve => { settle = resolve; });
    act(() => { void client.invalidateQueries({ queryKey: ["transactions"] }); });
    await waitFor(() => expect(client.isFetching()).toBe(1));

    write = () => { readLinks = async () => { throw outage(); }; throw failure("NOT_FOUND", 404); };
    await userEvent.click(unlink);
    expect(await screen.findByRole("alert")).toHaveTextContent("Refund details aren't available");
    await act(async () => { settle(links); });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText("Store refund")).not.toBeInTheDocument();
  });

  it("does not let an older link's late success undo a newer refusal", async () => {
    const expectWithdrawn = () => {
      expect(screen.getByRole("alert")).toHaveTextContent("Refund details aren't available");
      expect(screen.queryByText("Kitchen shop")).not.toBeInTheDocument();
      expect(screen.queryByText(/100\.00/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Unlink/ })).not.toBeInTheDocument();
    };
    const first = show(transaction({}));
    const succeedLate = await holdLink();
    first.unmount();

    // Reopened, still unlinked. The expense has since become private.
    show(transaction({}));
    write = () => { readLinks = async () => { throw outage(); }; throw failure("NOT_FOUND", 404); };
    await pickExpense();
    await screen.findByText(/Refund details aren't available/);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expectWithdrawn();

    const cameBack = vi.fn();
    const stop = client.getQueryCache().subscribe(() => {
      if (client.getQueryData<Links | null>(["transactions", "refunds", "links", "refund-1"])?.original) cameBack();
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await succeedLate();
    stop();
    expect(cameBack).not.toHaveBeenCalled();
    expectWithdrawn();
    // The link was written, so the figures still refresh.
    for (const queryKey of [["budgets"], ["reports", "cashflow"]]) expect(invalidate).toHaveBeenCalledWith({ queryKey });

    readLinks = async () => ({ original, refunds: [] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Unlink refund from Kitchen shop" })).toBeInTheDocument();
  });

  it.each(["links", "expenses"])("does not let a late success undo a refused read of the %s", async (read) => {
    show(transaction({}));
    const succeedLate = await holdLink();
    if (read === "links") readLinks = async () => { throw failure("NOT_FOUND", 404); };
    else api.list.mockRejectedValue(failure("FORBIDDEN", 403));
    await refetch();
    expect(await screen.findByText(/aren't available/)).toBeInTheDocument();

    readLinks = async () => { throw outage(); };
    await succeedLate();
    expect(screen.queryByText("Kitchen shop")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Unlink/ })).not.toBeInTheDocument();
  });

  it("keeps the refusal when a canceled recovery read answers across a second reopen", async () => {
    const first = show(transaction({}));
    const succeedLate = await holdLink();
    first.unmount();

    const reopened = show(transaction({}));
    write = () => { readLinks = async () => { throw outage(); }; throw failure("NOT_FOUND", 404); };
    await pickExpense();
    await screen.findByText(/Refund details aren't available/);
    await waitFor(() => expect(client.isFetching()).toBe(0));

    const recovery = Promise.withResolvers<Links>();
    readLinks = () => recovery.promise;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(client.isFetching()).toBe(1));
    const signal = api.call.mock.calls.at(-1)?.[1]?.signal as AbortSignal | undefined;
    reopened.unmount();
    expect(signal?.aborted).toBe(true);
    // The transport can still yield a result after cancellation.
    await act(async () => { recovery.resolve({ original, refunds: [] }); });

    readLinks = async () => { throw outage(); };
    show(transaction({}));
    await screen.findByText(/Refund details aren't available/);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await succeedLate();
    expect(screen.getByRole("alert")).toHaveTextContent("Refund details aren't available");
    expect(screen.queryByText("Kitchen shop")).not.toBeInTheDocument();
    expect(screen.queryByText(/100\.00/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Unlink/ })).not.toBeInTheDocument();

    readLinks = async () => ({ original: { ...original, name: "Verified expense" }, refunds: [] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Unlink refund from Verified expense" })).toBeInTheDocument();
  });

  it("keeps the verified link when an older success follows a successful recovery read", async () => {
    show(transaction({}));
    const succeedLate = await holdLink();
    readLinks = async () => { throw failure("NOT_FOUND", 404); };
    await refetch();
    await screen.findByText(/Refund details aren't available/);
    readLinks = async () => ({ original: { ...original, id: "expense-2", name: "Current expense" }, refunds: [] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Unlink refund from Current expense" })).toBeInTheDocument();

    readLinks = async () => { throw outage(); };
    await succeedLate();
    expect(screen.getByRole("button", { name: "Unlink refund from Current expense" })).toBeInTheDocument();
    expect(screen.queryByText("Kitchen shop")).not.toBeInTheDocument();
  });

  it("leaves the reads alone when the refusal belongs to an earlier session", async () => {
    links = { original: null, refunds: [refund] };
    activateOperationLifetime(createOperationLifetime());
    write = () => { activateOperationLifetime(createOperationLifetime()); throw failure("NOT_FOUND", 404); };
    show(expense({}));
    await userEvent.click(await screen.findByRole("button", { name: "Unlink refund Store refund" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("It may have been deleted");
    expect(screen.getByText("Store refund")).toBeInTheDocument();
    expect(api.call.mock.calls.filter(([, options]) => !options?.method)).toHaveLength(1);
  });

  it("keeps the last links through a failed refresh, with a way to retry", async () => {
    links = { original, refunds: [] };
    show(transaction({}));
    expect(await screen.findByText("Kitchen shop")).toBeInTheDocument();
    readLinks = async () => { throw outage(); };
    await refetch();
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(screen.getByText("Kitchen shop")).toBeInTheDocument();

    readLinks = async () => links;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/could not be refreshed/)).not.toBeInTheDocument());
    expect(screen.getByText("Kitchen shop")).toBeInTheDocument();
  });

  it("starts no new link until the current one is confirmed", async () => {
    show(transaction({}));
    const start = await screen.findByRole("button", { name: "Link to an expense" });
    await waitFor(() => expect(start).toBeEnabled());

    let settle = (_answer: Links) => {};
    readLinks = () => new Promise(resolve => { settle = resolve; });
    act(() => { void client.invalidateQueries({ queryKey: ["transactions"] }); });
    await waitFor(() => expect(start).toBeDisabled());
    await act(async () => { settle(links); });
    await waitFor(() => expect(start).toBeEnabled());

    readLinks = async () => { throw outage(); };
    await refetch();
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(start).toBeDisabled();
  });

  it("keeps an open picker through a failed refresh, but lets nothing be picked", async () => {
    show(transaction({}));
    await openPicker();
    const match = await screen.findByRole("button", { name: /Kitchen shop/ });
    await waitFor(() => expect(match).toBeEnabled());
    readLinks = async () => { throw outage(); };
    await refetch();
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(match).toBeInTheDocument();
    expect(match).toBeDisabled();
  });

  it.each(REFUSALS)("withdraws the listed expenses at once on a %s, for every search already made", async (status, code) => {
    show(transaction({}));
    await openPicker();
    expect(await screen.findByRole("button", { name: /Kitchen shop/ })).toBeInTheDocument();

    api.list.mockRejectedValue(failure(code, status));
    const search = screen.getByLabelText("Find the original expense");
    await userEvent.type(search, "k");
    expect(await screen.findByRole("alert")).toHaveTextContent("Expenses aren't available");
    await userEvent.clear(search);
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByRole("button", { name: /Kitchen shop/ })).not.toBeInTheDocument();
  });

  it("keeps the listed expenses through a failed refresh, but lets none be picked", async () => {
    show(transaction({}));
    await openPicker();
    const match = await screen.findByRole("button", { name: /Kitchen shop/ });
    api.list.mockRejectedValue(outage());
    await refetch();
    expect(await screen.findByText(/Expenses could not be refreshed/)).toBeInTheDocument();
    expect(match).toBeInTheDocument();
    expect(match).toBeDisabled();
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
