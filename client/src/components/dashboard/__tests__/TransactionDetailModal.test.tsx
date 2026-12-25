import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Transaction } from "@/lib/api";
import { TransactionDetailModal } from "../TransactionDetailModal";

vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) => `${currency} ${value.toFixed(2)}`,
    formatDate: (date: Date) => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`,
  }),
}));
vi.mock("@/components/transactions/AddTransactionModal", () => ({
  AddTransactionModal: ({ transaction, onOpenChange }: {
    transaction?: Transaction | null; onOpenChange?: (open: boolean) => void;
  }) => (
    <section aria-label="Editor">
      {transaction?.id}
      <button onClick={() => onOpenChange?.(false)}>Close editor</button>
    </section>
  ),
}));

const groceries: Transaction = {
  id: "tx-1", householdId: "hh", accountId: "account", name: "Groceries", date: "2026-02-12",
  amount: { amount: "12.35", currency: "ZMW" }, type: "expense", accountName: "Wallet", notes: "Weekly shop",
  isPending: false, isRecurring: false, isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false,
  createdAt: "2026-02-12T12:00:00Z", updatedAt: "2026-02-12T12:00:00Z",
};

function Harness({ transaction }: { transaction: Transaction }) {
  const [selected, setSelected] = useState<Transaction | null>(transaction);
  return <TransactionDetailModal transaction={selected} onClose={() => setSelected(null)} />;
}

it("shows the saved values in the transaction's own currency, with nothing to type into", () => {
  render(<Harness transaction={groceries} />);
  const details = within(screen.getByRole("dialog", { name: "Transaction Details" }));
  expect(details.getByText("ZMW -12.35")).toBeInTheDocument();
  for (const value of ["Groceries", "2026-2-12", "Wallet", "Uncategorized", "Weekly shop"]) {
    expect(details.getByText(value)).toBeInTheDocument();
  }
  expect(details.queryByRole("textbox")).not.toBeInTheDocument();
});

it("hands the transaction to the real editor, and closes it", async () => {
  render(<Harness transaction={groceries} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit transaction" }));
  expect(await screen.findByRole("region", { name: "Editor" })).toHaveTextContent("tx-1");
  expect(screen.queryByRole("dialog", { name: "Transaction Details" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
  expect(screen.queryByRole("region", { name: "Editor" })).not.toBeInTheDocument();
});

it("offers no editor for a balance adjustment, which the editor cannot change", () => {
  render(<Harness transaction={{ ...groceries, type: "balance_adjustment" }} />);
  expect(screen.queryByRole("button", { name: "Edit transaction" })).not.toBeInTheDocument();
});
