/** FIN-06: finds the expense a refund pays back. */
import { useId, useState } from "react";
import { format, parseISO } from "date-fns";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useTransactions } from "@/hooks/useTransactions";
import type { Transaction } from "@/lib/api";
import { compareMoneyDto, formatCurrency } from "@/lib/money";

const SEARCH_DELAY_MS = 300;
const RESULT_LIMIT = 50;

interface RefundOriginalPickerProps {
  refund: Transaction;
  isSaving: boolean;
  onPick: (originalId: string) => void;
  onCancel: () => void;
}

/** The server decides; this only leaves out expenses it would certainly refuse. */
function couldBeOriginal(refund: Transaction, expense: Transaction): boolean {
  return expense.type === "expense" && !expense.isPending && expense.status !== "pending" &&
    expense.isPrivate === refund.isPrivate && expense.amount.currency === refund.amount.currency &&
    compareMoneyDto(expense.amount, refund.amount) >= 0;
}

export function RefundOriginalPicker({ refund, isSaving, onPick, onCancel }: RefundOriginalPickerProps) {
  const inputId = useId();
  const [search, setSearch] = useState("");
  const term = useDebouncedValue(search.trim(), SEARCH_DELAY_MS);
  const { data, isPending, isError } = useTransactions({ type: "expense", limit: RESULT_LIMIT, ...(term ? { search: term } : {}) });
  const expenses = (data?.transactions ?? []).filter(expense => couldBeOriginal(refund, expense));

  return (
    <div className="space-y-2">
      <Label htmlFor={inputId}>Find the original expense</Label>
      <Input id={inputId} type="search" autoFocus value={search} placeholder="Search by name"
        onChange={event => setSearch(event.target.value)} />
      {isPending && <p role="status" className="text-sm text-muted-foreground">Loading expenses…</p>}
      {isError && <p role="alert" className="text-sm text-destructive">Expenses could not be loaded. Try again.</p>}
      {data && expenses.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          No matching expense. It must be posted, in {refund.amount.currency}, and at least {formatCurrency(refund.amount)}.
        </p>
      )}
      {expenses.length > 0 && (
        <ul aria-label="Matching expenses" className="max-h-60 overflow-y-auto divide-y rounded-md border">
          {expenses.map(expense => (
            <li key={expense.id}>
              <button type="button" disabled={isSaving} onClick={() => onPick(expense.id)}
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
