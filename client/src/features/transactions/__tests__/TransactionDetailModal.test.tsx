import { webcrypto } from "node:crypto";
import { ORDINARY_CREATE_PREWRITE_VALIDATION } from "@shared/ordinary-transaction-create";
import { act, cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { TransactionDetailModal } from "../components/TransactionDetailModal";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import type { CreateTransactionInput } from "@/lib/api";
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

// FIN-06: covered by TransactionRefundSection.test.tsx; here only its place in the panel matters.
vi.mock("../components/TransactionRefundSection", () => ({
  TransactionRefundSection: ({ transaction }: { transaction: TransactionWithDetails }) => <p>Refund section for {transaction.id}</p>,
}));

const createCopy = vi.hoisted(() => vi.fn());
const createOptions = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useTransactions", () => ({
  useReviewTransaction: () => ({ mutate: vi.fn(), isPending: false }),
  useCreateTransaction: (options: unknown) => {
    createOptions(options);
    return { mutateAsync: createCopy, isPending: false };
  },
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
  let identityStore: Map<string, string>;
  const reactivate = () => activateOperationLifetime(createOperationLifetime(identity));
  const initialButton = () => screen.getByRole("button", { name: "Duplicate Transaction" });
  const retryButton = () => screen.getByRole("button", { name: "Retry pending copy" });
  const startCopy = async () => {
    await waitFor(() => expect(initialButton()).toBeEnabled());
    fireEvent.click(initialButton());
  };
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
    identityStore = new Map();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => identityStore.get(key) ?? null,
      setItem: (key: string, value: string) => { identityStore.set(key, value); },
      removeItem: (key: string) => { identityStore.delete(key); },
      clear: () => identityStore.clear(),
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T21:50:00Z"));
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    await Promise.resolve();
    identity = { subject: crypto.randomUUID(), household: source.householdId };
    reactivate();
    createCopy.mockReset().mockResolvedValue(success);
    createOptions.mockClear();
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
    await startCopy();
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the server");
    const original = createCopy.mock.calls[0][0];
    expect(original).toMatchObject({ date: "2026-11-30", amount: source.amount, notes: source.notes });
    opened.unmount();

    vi.setSystemTime(new Date("2026-11-30T22:10:00Z"));
    const updated = { ...source, amount: { amount: "57.50", currency: "USD" } };
    const remounted = renderCopy(updated);
    await waitFor(() => expect(retryButton()).toBeEnabled());
    fireEvent.click(retryButton());
    await waitFor(() => expect(remounted.onClose).toHaveBeenCalledOnce());
    expect(createCopy.mock.calls[1][0]).toEqual(original);
    remounted.unmount();

    const reopened = renderCopy(updated);
    await startCopy();
    await waitFor(() => expect(reopened.onClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(3);
    const next = createCopy.mock.calls[2][0];
    expect(next).toMatchObject({ date: "2026-12-01", amount: updated.amount });
    expect(next.idempotencyKey).not.toBe(original.idempotencyKey);
  });

  it("after retirement requires the original date, source identity and terms to match the stored digest", async () => {
    createCopy.mockRejectedValueOnce(new TypeError("Lost copy acknowledgement"));
    const opened = renderCopy();
    await startCopy();
    await screen.findByRole("alert");
    const original = createCopy.mock.calls[0][0];
    expect(identityStore.size).toBe(1);
    const [[storageKey, stored]] = identityStore.entries();
    expect(storageKey).toMatch(/^capital\.ordinary-duplicate\.v1:[a-f0-9]{64}$/);
    expect(JSON.parse(stored!)).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/), original.idempotencyKey]]);
    opened.unmount();
    retireOperationLifetime();
    reactivate();
    vi.setSystemTime(new Date("2026-11-30T22:10:00Z"));
    const reopened = renderCopy({ ...source, id: "another-original" });
    await startCopy();
    await waitFor(() => expect(reopened.onClose).toHaveBeenCalledOnce());
    const other = createCopy.mock.calls[1][0];
    expect(other.idempotencyKey).not.toBe(original.idempotencyKey);
    expect(Array.from(identityStore.entries())).toEqual([[storageKey, stored]]);

    const recoveredClose = vi.fn();
    reopened.show({ ...source, notes: "Updated annotation" }, recoveredClose);
    await screen.findByLabelText("Original copy date");
    expect(retryButton()).toBeDisabled();
    const chooseDate = (value: string) => fireEvent.change(screen.getByLabelText("Original copy date"), { target: { value } });
    chooseDate(original.date);
    fireEvent.click(retryButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("If the details changed");
    expect(createCopy).toHaveBeenCalledTimes(2);

    reopened.show(source, recoveredClose);
    chooseDate("2026-12-01");
    fireEvent.click(retryButton());
    await waitFor(() => expect(retryButton()).toBeEnabled());
    expect(createCopy).toHaveBeenCalledTimes(2);
    chooseDate(original.date);
    fireEvent.click(retryButton());
    await waitFor(() => expect(recoveredClose).toHaveBeenCalledOnce());
    expect(createCopy.mock.calls[2][0]).toEqual(original);
    expect(identityStore.size).toBe(0);
  });

  it("uses a fresh key for a deliberate second copy of the same source and terms on the same date", async () => {
    const first = renderCopy();
    await startCopy();
    await waitFor(() => expect(first.onClose).toHaveBeenCalledOnce());
    first.unmount();
    const second = renderCopy();
    await startCopy();
    await waitFor(() => expect(second.onClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(2);
    const original = createCopy.mock.calls[0][0], deliberate = createCopy.mock.calls[1][0];
    expect(deliberate).toEqual({ ...original, idempotencyKey: deliberate.idempotencyKey });
    expect(deliberate.idempotencyKey).not.toBe(original.idempotencyKey);
  });

  it("releases a refused overlong copy after retry storage recovers and permits a corrected source name", async () => {
    const longName = "n".repeat(255);
    const refused = async ({ idempotencyKey }: CreateTransactionInput) => {
      throw Object.assign(new Error("Synthetic name length refusal"), {
        status: 400, code: "VALIDATION_ERROR",
        details: { outcome: ORDINARY_CREATE_PREWRITE_VALIDATION, idempotencyKey },
        fields: [{ field: "name", message: "Name is too long" }],
      });
    };
    createCopy.mockImplementationOnce(refused).mockImplementationOnce(refused);
    const remove = vi.spyOn(sessionStorage, "removeItem").mockImplementationOnce(() => {
      throw new Error("Synthetic storage removal failed");
    });
    const opened = renderCopy({ ...source, name: longName });
    await startCopy();
    expect(await screen.findByRole("alert")).toHaveTextContent("The transaction copy could not be confirmed");
    const original: CreateTransactionInput = createCopy.mock.calls[0][0];
    expect(original.name).toBe(`${longName} (copy)`);
    expect(identityStore.size).toBe(1);
    const [[storageKey, stored]] = identityStore.entries();
    expect(stored).toContain(original.idempotencyKey);
    expect(remove).toHaveBeenCalledExactlyOnceWith(storageKey);
    expect(opened.onClose).not.toHaveBeenCalled();

    fireEvent.click(retryButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Some of the details aren't valid");
    expect(createCopy).toHaveBeenCalledTimes(2);
    expect(createCopy.mock.calls[1][0]).toEqual(original);
    expect(identityStore.size).toBe(0);
    expect(opened.onClose).not.toHaveBeenCalled();

    opened.show({ ...source, name: "Corrected source" });
    await startCopy();
    await waitFor(() => expect(opened.onClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(3);
    const corrected = createCopy.mock.calls[2][0];
    expect(corrected).toEqual({ ...original, name: "Corrected source (copy)", idempotencyKey: corrected.idempotencyKey });
    expect(corrected.idempotencyKey).not.toBe(original.idempotencyKey);
    remove.mockRestore();
  });

  it("claims rapid repeated clicks and settles a late acknowledgement without closing a different view", async () => {
    let resolve!: (value: typeof success) => void;
    createCopy.mockImplementationOnce(() => new Promise<typeof success>(settle => { resolve = settle; }));
    const view = renderCopy();
    await waitFor(() => expect(initialButton()).toBeEnabled());
    const button = initialButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(createCopy).toHaveBeenCalledOnce());
    const nextClose = vi.fn();
    view.show({ ...source, id: "another-source", name: "Another source" }, nextClose);
    await act(async () => { resolve(success); });
    expect(view.onClose).not.toHaveBeenCalled();
    expect(nextClose).not.toHaveBeenCalled();
    expect(createOptions).toHaveBeenCalledWith({ feedback: "caller" });
    await startCopy();
    await waitFor(() => expect(nextClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(2);
    expect(createCopy.mock.calls[1][0]).toMatchObject({ name: "Another source (copy)" });
  });

  it("settles a late first keyed pre-write refusal after the original view closes", async () => {
    let refuse!: (error: Error) => void;
    createCopy.mockImplementationOnce(() => new Promise<typeof success>((_resolve, reject) => { refuse = reject; }));
    const first = renderCopy();
    await startCopy();
    await waitFor(() => expect(createCopy).toHaveBeenCalledOnce());
    const original: CreateTransactionInput = createCopy.mock.calls[0][0];
    expect(identityStore.size).toBe(1);
    first.unmount();
    const newer = renderCopy();
    await waitFor(() => expect(retryButton()).toBeEnabled());
    await act(async () => { refuse(Object.assign(new Error("Synthetic schema refusal"), {
      status: 400, code: "VALIDATION_ERROR",
      details: { outcome: ORDINARY_CREATE_PREWRITE_VALIDATION, idempotencyKey: original.idempotencyKey },
    })); });
    expect(identityStore.size).toBe(0);
    expect(newer.onClose).not.toHaveBeenCalled();
    expect(first.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    await startCopy();
    await waitFor(() => expect(newer.onClose).toHaveBeenCalledOnce());
    expect(createCopy).toHaveBeenCalledTimes(2);
    expect(createCopy.mock.calls[1][0].idempotencyKey).not.toBe(original.idempotencyKey);
  });
});

it("offers the real full edit handoff with the selected privacy, owner and version", () => {
  const onEdit = vi.fn(), row = { ...baseTransaction, isPrivate: true, ownerUserId: "actor" };
  renderAt("/transactions", row, vi.fn(), onEdit);
  fireEvent.click(screen.getByRole("button", { name: "Edit transaction" })); expect(onEdit).toHaveBeenCalledWith(row);
});

it("offers full edit for a transfer but not for a balance adjustment", () => {
  const onEdit = vi.fn(), transfer = { ...baseTransaction, type: "transfer" as const };
  renderAt("/transactions", transfer, vi.fn(), onEdit);
  fireEvent.click(screen.getByRole("button", { name: "Edit transaction" })); expect(onEdit).toHaveBeenCalledWith(transfer);
  cleanup();
  renderAt("/transactions", { ...baseTransaction, type: "balance_adjustment" }, vi.fn(), onEdit);
  expect(screen.queryByRole("button", { name: "Edit transaction" })).not.toBeInTheDocument();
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

it("shows the refund section for the open transaction", () => {
  renderAt("/transactions", baseTransaction);
  expect(screen.getByText("Refund section for tx-1")).toBeInTheDocument();
});

describe("TransactionDetailModal keyboard close", () => {
  it("closes on Escape and saves the note being typed", () => {
    const onClose = vi.fn();
    const onUpdate = vi.fn();
    render(
      <TransactionDetailModal transaction={baseTransaction} onClose={onClose} onUpdate={onUpdate}
        onOpenRule={vi.fn()} onOpenRecurring={vi.fn()} />,
    );
    const notes = screen.getByRole("textbox", { name: "Notes" });
    notes.focus();
    fireEvent.change(notes, { target: { value: "Synthetic note" } });
    fireEvent.keyDown(notes, { key: "Escape" });

    expect(onUpdate).toHaveBeenCalledExactlyOnceWith("tx-1", { notes: "Synthetic note" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

it("saves the note only when it was changed", () => {
  const onUpdate = vi.fn();
  render(
    <TransactionDetailModal transaction={{ ...baseTransaction, notes: "Stored note" }} onClose={vi.fn()} onUpdate={onUpdate}
      onOpenRule={vi.fn()} onOpenRecurring={vi.fn()} />,
  );
  const notes = screen.getByRole("textbox", { name: "Notes" });
  fireEvent.blur(notes);
  expect(onUpdate).not.toHaveBeenCalled();

  fireEvent.change(notes, { target: { value: "" } });
  fireEvent.blur(notes);
  expect(onUpdate).toHaveBeenCalledExactlyOnceWith("tx-1", { notes: "" });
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
