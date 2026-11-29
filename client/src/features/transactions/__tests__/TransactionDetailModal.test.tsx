import { webcrypto } from "node:crypto";
import { act, cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { TransactionDetailModal } from "../components/TransactionDetailModal";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import type { TransactionWithDetails } from "../types";

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({
    data: {
      categories: [
        { id: "cat-1", name: "Groceries", groupName: "Food" },
        { id: "cat-2", name: "Rent", groupName: "Housing" },
        { id: "11111111-1111-4111-8111-111111111111", name: "Real category", groupName: "Food" },
      ],
    },
  }),
}));

vi.mock("@/hooks/useTags", () => ({
  useTags: () => ({ data: [] }),
  useTransactionTags: () => ({ data: [] }),
  useAddTagsToTransaction: () => ({ mutate: vi.fn(), isPending: false }),
  useRemoveTagFromTransaction: () => ({ mutate: vi.fn(), isPending: false }),
  useCreateTag: () => ({ mutate: vi.fn(), isPending: false }),
}));

const createCopy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useTransactions", () => ({
  useReviewTransaction: () => ({ mutate: vi.fn(), isPending: false }),
  useCreateTransaction: () => ({ mutateAsync: createCopy, isPending: false }),
}));

function renderAt(initialPath: string, transaction: TransactionWithDetails, onOpenRule = vi.fn(), onEdit?: (row: TransactionWithDetails) => void) {
  const { hook, searchHook, history } = memoryLocation({
    path: initialPath,
    record: true,
  });
  render(
    <Router hook={hook} searchHook={searchHook}>
      <TransactionDetailModal
        transaction={transaction}
        onClose={vi.fn()}
        onUpdate={vi.fn()}
        onOpenRule={onOpenRule}
        onOpenRecurring={vi.fn()}
        {...(onEdit ? { onEdit } : {})}
      />
    </Router>,
  );
  return { history: history! };
}

const baseTransaction: TransactionWithDetails = {
  id: "tx-1",
  householdId: "h-1",
  accountId: "acc-1",
  date: "2026-01-05",
  name: "Whole Foods",
  amount: { amount: "-42.50", currency: "USD" },
  type: "expense",
  categoryId: "cat-1",
  isPending: false,
  isRecurring: false,
  isExcludedFromReports: false,
  isExcludedFromBudget: false,
  isPrivate: false,
  createdAt: "2026-01-05T00:00:00Z",
  updatedAt: "2026-01-05T00:00:00Z",
  accountName: "Checking",
} as unknown as TransactionWithDetails;

describe("Duplicate Transaction retry", () => {
  const source = { ...baseTransaction, amount: { amount: "42.50", currency: "USD" }, notes: "Original private annotation" };
  const success = { transaction: { id: "copy" } };
  let identity: { subject: string; household: string };
  const reactivate = () => activateOperationLifetime(createOperationLifetime(identity));
  const initialButton = () => screen.getByRole("button", { name: "Duplicate Transaction" });
  const retryButton = () => screen.getByRole("button", { name: "Retry pending copy" });
  const renderCopy = (row: TransactionWithDetails = source, onClose = vi.fn()) => {
    const { hook, searchHook } = memoryLocation({ path: "/transactions" });
    const modal = (transaction: TransactionWithDetails, close: () => void) => (
      <Router hook={hook} searchHook={searchHook}>
        <TransactionDetailModal transaction={transaction} onClose={close}
          onUpdate={vi.fn()} onOpenRule={vi.fn()} onOpenRecurring={vi.fn()} />
      </Router>
    );
    const view = render(modal(row, onClose));
    return { ...view, onClose, show: (next: TransactionWithDetails, close = onClose) => view.rerender(modal(next, close)) };
  };

  beforeEach(async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T21:50:00Z"));
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    await Promise.resolve();
    identity = { subject: crypto.randomUUID(), household: source.householdId };
    reactivate();
    createCopy.mockReset().mockResolvedValue(success);
  });
  afterEach(async () => {
    cleanup();
    retireOperationLifetime();
    sessionStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setHouseholdCalendarTimeZone(null);
    await Promise.resolve();
  });

  it("preserves the pending copy across midnight, modal remount and source changes, then allows a deliberate new copy", async () => {
    createCopy.mockRejectedValueOnce(new TypeError("Lost copy acknowledgement"));
    const opened = renderCopy();
    fireEvent.click(initialButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Lost copy acknowledgement");
    const original = createCopy.mock.calls[0][0];
    expect(original).toMatchObject({ date: "2026-11-30", amount: source.amount, notes: source.notes });
    opened.unmount();

    vi.setSystemTime(new Date("2026-11-30T22:10:00Z"));
    const updated = { ...source, amount: { amount: "57.50", currency: "USD" } };
    const remounted = renderCopy(updated);
    fireEvent.click(retryButton());
    await waitFor(() => expect(remounted.onClose).toHaveBeenCalledOnce());
    expect(createCopy.mock.calls[1][0]).toEqual(original);
    remounted.unmount();

    const reopened = renderCopy(updated);
    fireEvent.click(initialButton());
    await waitFor(() => expect(reopened.onClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(3);
    const next = createCopy.mock.calls[2][0];
    expect(next).toMatchObject({ date: "2026-12-01", amount: updated.amount });
    expect(next.idempotencyKey).not.toBe(original.idempotencyKey);
  });

  it("after retirement requires the original date, source identity and terms to match the stored digest", async () => {
    const identityStore = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => identityStore.get(key) ?? null,
      setItem: (key: string, value: string) => { identityStore.set(key, value); },
      removeItem: (key: string) => { identityStore.delete(key); },
      clear: () => identityStore.clear(),
    });
    createCopy.mockRejectedValueOnce(new TypeError("Lost copy acknowledgement"));
    const opened = renderCopy();
    fireEvent.click(initialButton());
    await screen.findByRole("alert");
    const original = createCopy.mock.calls[0][0];
    const storageKey = `capital.ordinary-duplicate.v1:${JSON.stringify([identity.subject, identity.household])}`;
    expect(Array.from(identityStore.keys())).toEqual([storageKey]);
    const stored = identityStore.get(storageKey);
    expect(JSON.parse(stored!)).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/), original.idempotencyKey]]);
    opened.unmount();
    retireOperationLifetime();
    reactivate();
    vi.setSystemTime(new Date("2026-11-30T22:10:00Z"));
    const reopened = renderCopy({ ...source, id: "another-original" });
    expect(retryButton()).toBeDisabled();
    const chooseDate = (value: string) => fireEvent.change(screen.getByLabelText("Original copy date"), { target: { value } });
    chooseDate(original.date);
    fireEvent.click(retryButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Open the original transaction");
    expect(createCopy).toHaveBeenCalledOnce();

    reopened.show({ ...source, notes: "Updated annotation" });
    chooseDate(original.date);
    fireEvent.click(retryButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("If the details changed");
    expect(createCopy).toHaveBeenCalledOnce();

    reopened.show(source);
    chooseDate("2026-12-01");
    fireEvent.click(retryButton());
    await waitFor(() => expect(retryButton()).toBeEnabled());
    expect(createCopy).toHaveBeenCalledOnce();
    chooseDate(original.date);
    fireEvent.click(retryButton());
    await waitFor(() => expect(reopened.onClose).toHaveBeenCalledOnce());
    expect(createCopy.mock.calls[1][0]).toEqual(original);
    expect(identityStore.size).toBe(0);
  });

  it("claims rapid repeated clicks and settles a late acknowledgement without closing a different view", async () => {
    let resolve!: (value: typeof success) => void;
    createCopy.mockImplementationOnce(() => new Promise<typeof success>(settle => { resolve = settle; }));
    const view = renderCopy();
    const button = initialButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(createCopy).toHaveBeenCalledOnce());
    const nextClose = vi.fn();
    view.show({ ...source, id: "another-source", name: "Another source" }, nextClose);
    await act(async () => { resolve(success); });
    expect(view.onClose).not.toHaveBeenCalled();
    expect(nextClose).not.toHaveBeenCalled();
    fireEvent.click(initialButton());
    await waitFor(() => expect(nextClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(2);
    expect(createCopy.mock.calls[1][0]).toMatchObject({ name: "Another source (copy)" });
  });
});

it("offers the real full edit handoff with the selected privacy, owner and version", () => {
  const onEdit = vi.fn(), row = { ...baseTransaction, isPrivate: true, ownerUserId: "actor" };
  renderAt("/transactions", row, vi.fn(), onEdit);
  fireEvent.click(screen.getByRole("button", { name: "Edit transaction" })); expect(onEdit).toHaveBeenCalledWith(row);
});

describe("TransactionDetailModal deep links (audit v2 P2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("navigates to the transactions list filtered by category when 'View transactions' is clicked", () => {
    const { history } = renderAt("/", baseTransaction);

    const viewTransactionsButton = screen.getByRole("button", {
      name: /view transactions/i,
    });
    fireEvent.click(viewTransactionsButton);

    const lastUrl = history[history.length - 1];
    expect(lastUrl.startsWith("/transactions?")).toBe(true);
    const params = new URLSearchParams(lastUrl.split("?")[1]);
    expect(params.get("categoryId")).toBe("cat-1");
  });

  it("falls back to the account filter when the transaction has no category", () => {
    const { history } = renderAt("/", {
      ...baseTransaction,
      categoryId: undefined,
    });

    const viewTransactionsButton = screen.getByRole("button", {
      name: /view transactions/i,
    });
    fireEvent.click(viewTransactionsButton);

    const lastUrl = history[history.length - 1];
    const params = new URLSearchParams(lastUrl.split("?")[1]);
    expect(params.get("accountId")).toBe("acc-1");
    expect(params.get("categoryId")).toBeNull();
  });

  it("links the account badge to the account detail page", () => {
    renderAt("/", baseTransaction);

    const accountLink = screen.getByRole("link", { name: /checking/i });
    expect(accountLink).toHaveAttribute("href", "/accounts/acc-1");
  });

  it("links to the recurring rule when the transaction is recurring", () => {
    renderAt("/", {
      ...baseTransaction,
      isRecurring: true,
      recurringTransactionId: "rec-9",
    });

    const recurringLink = screen.getByRole("link", {
      name: /view recurring rule/i,
    });
    expect(recurringLink).toHaveAttribute("href", "/recurring?ruleId=rec-9");
  });

  it("does not render a recurring rule link when the transaction is not recurring", () => {
    renderAt("/", baseTransaction);

    expect(
      screen.queryByRole("link", { name: /view recurring rule/i }),
    ).not.toBeInTheDocument();
  });
});

describe("TransactionDetailModal rule handoff", () => {
  it("passes the selected category UUID and its display label from the clicked transaction", () => {
    const onOpenRule = vi.fn();
    const categoryId = "11111111-1111-4111-8111-111111111111";
    renderAt("/", { ...baseTransaction, categoryId }, onOpenRule);
    expect(screen.getByRole("dialog", { name: "Transaction details" })).toHaveAccessibleDescription(
      "Review and update this transaction, or create a rule using its merchant and category.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Create Rule" }));
    expect(onOpenRule).toHaveBeenCalledWith("Whole Foods", categoryId, "Real category");
  });

  it("passes no category reference for an uncategorized transaction", () => {
    const onOpenRule = vi.fn();
    renderAt("/", { ...baseTransaction, categoryId: undefined }, onOpenRule);
    fireEvent.click(screen.getByRole("button", { name: "Create Rule" }));
    expect(onOpenRule).toHaveBeenCalledWith("Whole Foods", null, "");
  });
});
