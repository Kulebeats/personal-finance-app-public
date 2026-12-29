import { lazy, Suspense, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useFormatters } from "@/contexts/SettingsContext";
import type { Transaction } from "@/lib/api";
import { transactionDay } from "./transactionDay";
import { dashboardTransferDirection, formatDashboardTransactionAmount } from "./dashboardTransactionDisplay";

// Loaded on first use, so the editor adds nothing to the dashboard's own download.
const AddTransactionModal = lazy(() =>
  import("@/components/transactions/AddTransactionModal").then((module) => ({ default: module.AddTransactionModal })),
);

interface TransactionDetailModalProps {
  transaction: Transaction | null;
  onClose: () => void;
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-4 gap-4 text-sm">
      <dt className="text-right font-medium">{label}</dt>
      <dd className="col-span-3 min-w-0 break-words">{value}</dd>
    </div>
  );
}

/** What a dashboard row opens: the transaction as saved, and the app's own editor to change or delete it. */
export function TransactionDetailModal({ transaction, onClose }: TransactionDetailModalProps) {
  const { formatCurrency, formatDate } = useFormatters();
  const [editing, setEditing] = useState<Transaction | null>(null);

  const direction = transaction ? dashboardTransferDirection(transaction) : null;

  return (
    <>
      <Dialog open={!!transaction} onOpenChange={(open) => { if (!open) onClose(); }}>
        {transaction && (
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>Transaction Details</DialogTitle>
              <DialogDescription>
                {transaction.type === "balance_adjustment"
                  ? "A balance adjustment. Change it by adjusting the account's balance."
                  : "Choose Edit to change or delete this transaction."}
              </DialogDescription>
            </DialogHeader>
            <p className="min-w-0 text-center text-3xl font-bold [overflow-wrap:anywhere]">
              {formatDashboardTransactionAmount(transaction, formatCurrency)}
            </p>
            <dl className="grid gap-3">
              <DetailRow label="Name" value={transaction.name} />
              {direction && <DetailRow label="Type" value={direction} />}
              <DetailRow label="Date" value={formatDate(transactionDay(transaction.date))} />
              {transaction.accountName && <DetailRow label="Account" value={transaction.accountName} />}
              {!direction && <DetailRow label="Category" value={transaction.categoryName || "Uncategorized"} />}
              {transaction.notes && <DetailRow label="Notes" value={transaction.notes} />}
            </dl>
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Done</Button>
              {transaction.type !== "balance_adjustment" && (
                <Button onClick={() => { setEditing(transaction); onClose(); }}>Edit transaction</Button>
              )}
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      {editing && (
        <Suspense fallback={null}>
          <AddTransactionModal open transaction={editing} onOpenChange={(open) => { if (!open) setEditing(null); }} />
        </Suspense>
      )}
    </>
  );
}
