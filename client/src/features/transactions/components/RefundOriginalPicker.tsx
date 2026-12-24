/** FIN-06: finds the expense a refund pays back. */
import { useId, useState } from "react";
import { format, parseISO } from "date-fns";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useAccounts } from "@/hooks/useAccounts";
import type { Account, Transaction } from "@/lib/api";
import { compareMoneyDto, formatCurrency } from "@/lib/money";
import { useRefundCandidates } from "../hooks/useRefundLinks";
import { RefundReadNotice } from "./RefundReadNotice";

const SEARCH_DELAY_MS = 300;

interface RefundOriginalPickerProps {
  refund: Transaction;
  /** False while a save is running or the refund's own links are unconfirmed. */
  canPick: boolean;
  isSaving: boolean;
  onPick: (originalId: string) => void;
  onCancel: () => void;
}

/**
 * Whether a row is hidden from other members, by its own flag or its account's.
 * This member sees both rows, so two hidden rows are both theirs alone.
 * Undefined when the account is not in the list.
 */
function isRestricted(row: Transaction, accounts: Account[]): boolean | undefined {
  return row.isPrivate || accounts.find(account => account.id === row.accountId)?.isPrivate;
}

/** The server decides; this only leaves out expenses it would certainly refuse. */
function couldBeOriginal(refund: Transaction, expense: Transaction, accounts: Account[]): boolean {
  const [refundRestricted, expenseRestricted] = [isRestricted(refund, accounts), isRestricted(expense, accounts)];
  const canShareAudience = refundRestricted === undefined || expenseRestricted === undefined ||
    refundRestricted === expenseRestricted;
  return expense.type === "expense" && !expense.isPending && expense.status !== "pending" &&
    canShareAudience && expense.amount.currency === refund.amount.currency &&
    compareMoneyDto(expense.amount, refund.amount) >= 0;
}

export function RefundOriginalPicker({ refund, canPick, isSaving, onPick, onCancel }: RefundOriginalPickerProps) {
  const inputId = useId();
  const [search, setSearch] = useState("");
  const term = useDebouncedValue(search.trim(), SEARCH_DELAY_MS);
  const { rows, isRefused, hasFailed, isVerified, retry } = useRefundCandidates(term);
  const { data: accounts = [] } = useAccounts({ includeArchived: true, includeHidden: true });
  const expenses = (rows ?? []).filter(expense => couldBeOriginal(refund, expense, accounts));

  return (
    <div className="space-y-2">
      <Label htmlFor={inputId}>Find the original expense</Label>
      <Input id={inputId} type="search" autoFocus value={search} placeholder="Search by name"
        onChange={event => setSearch(event.target.value)} />
      {!rows && !isRefused && !hasFailed && <p role="status" className="text-sm text-muted-foreground">Loading expenses…</p>}
      {isRefused && <RefundReadNotice onRetry={retry} message="Expenses aren't available. Your access may have changed." />}
      {!isRefused && hasFailed && (
        <RefundReadNotice onRetry={retry} isQuiet={!!rows}
          message={rows ? "Expenses could not be refreshed. These are the last ones loaded." : "Expenses could not be loaded."} />
      )}
      {rows && expenses.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          No matching expense. It must be posted, in {refund.amount.currency}, and at least {formatCurrency(refund.amount)}.
        </p>
      )}
      {expenses.length > 0 && (
        <ul aria-label="Matching expenses" className="max-h-60 overflow-y-auto divide-y rounded-md border">
          {expenses.map(expense => (
            <li key={expense.id}>
              <button type="button" disabled={!canPick || !isVerified} onClick={() => onPick(expense.id)}
                className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-muted/50 disabled:opacity-50">
                <span>
                  <span className="block">{expense.merchantName || expense.name}</span>
                  <span className="block text-xs text-muted-foreground">{format(parseISO(expense.date), "MMM d, yyyy")}</span>
                </span>
                <span>{formatCurrency(expense.amount)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={isSaving}>Cancel</Button>
    </div>
  );
}
