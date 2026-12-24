/**
 * FIN-06: the refund part of the transaction panel. An income row can be linked
 * to the expense it pays back; an expense lists the refunds linked to it.
 */
import { useRef, useState } from "react";
import { format, parseISO } from "date-fns";
import { Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Transaction } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { formatCurrency } from "@/lib/money";
import { useChangeRefundLink, useRefundLinks, type LinkedTransaction, type RefundLinkChange } from "../hooks/useRefundLinks";
import { RefundOriginalPicker } from "./RefundOriginalPicker";
import { RefundReadNotice } from "./RefundReadNotice";

interface LinkedRowProps {
  row: LinkedTransaction;
  unlinkLabel: string;
  isSaving: boolean;
  onUnlink: () => void;
}

function LinkedRow({ row, unlinkLabel, isSaving, onUnlink }: LinkedRowProps) {
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span>
        <span className="block">{row.name}</span>
        <span className="block text-xs text-muted-foreground">
          {format(parseISO(row.date), "MMM d, yyyy")} · {formatCurrency(row.amount)}
        </span>
      </span>
      <Button type="button" variant="outline" size="sm" aria-label={unlinkLabel} disabled={isSaving} onClick={onUnlink}>
        Unlink
      </Button>
    </div>
  );
}

export function TransactionRefundSection({ transaction }: { transaction: Transaction }) {
  const isPosted = !transaction.isPending && transaction.status !== "pending";
  if (!isPosted || (transaction.type !== "income" && transaction.type !== "expense")) return null;
  // Keyed, so an open picker or an error never carries over to the next transaction.
  return <RefundLinksPanel key={transaction.id} transaction={transaction} />;
}

function RefundLinksPanel({ transaction }: { transaction: Transaction }) {
  const { rows: links, isRefused, hasFailed, isVerified, retry } = useRefundLinks(transaction.id);
  const change = useChangeRefundLink();
  const [isPicking, setIsPicking] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isRefund = transaction.type === "income";
  const original = links?.original;

  const save = (linkChange: RefundLinkChange) => change.mutate(linkChange, {
    onSuccess: () => {
      setIsPicking(false);
      // The button that was pressed is gone; keep keyboard users in this section.
      headingRef.current?.focus();
    },
  });

  if (isRefused) {
    return <RefundReadNotice onRetry={retry}
      message="Refund details aren't available. The transaction may have been removed, or your access may have changed." />;
  }
  if (hasFailed && !links) return <RefundReadNotice onRetry={retry} message="Refund details could not be loaded." />;
  // Most expenses have no refund. After an unlink the section stays, so focus has somewhere to go.
  if (!links || (!isRefund && links.refunds.length === 0 && change.isIdle && !hasFailed)) return null;

  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h3 ref={headingRef} tabIndex={-1} className="flex items-center gap-1.5 text-sm font-medium">
        <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
        {isRefund ? "Refund of an expense" : "Refunds"}
      </h3>
      {hasFailed && (
        <RefundReadNotice onRetry={retry} isQuiet message="Refund details could not be refreshed. These are the last ones loaded." />
      )}
      {(original || links.refunds.length > 0) && (
        <p className="text-xs text-muted-foreground">
          Budgets take linked refunds off the original expense, in the month it was spent.
        </p>
      )}
      {isRefund && original && (
        <LinkedRow row={original} unlinkLabel={`Unlink refund from ${original.name}`} isSaving={change.isPending}
          onUnlink={() => save({ kind: "unlink", refundId: transaction.id, originalId: original.id })} />
      )}
      {isRefund && !original && !isPicking && (
        <Button type="button" variant="outline" size="sm" disabled={!isVerified} onClick={() => setIsPicking(true)}>Link to an expense</Button>
      )}
      {isRefund && !original && isPicking && (
        <RefundOriginalPicker refund={transaction} canPick={isVerified && !change.isPending} isSaving={change.isPending}
          onPick={originalId => save({ kind: "link", refundId: transaction.id, originalId })}
          onCancel={() => { change.reset(); setIsPicking(false); }} />
      )}
      {!isRefund && links.refunds.length === 0 && <p className="text-sm">No refunds are linked.</p>}
      {!isRefund && links.refunds.length > 0 && (
        <ul aria-label="Linked refunds" className="space-y-3">
          {links.refunds.map(refund => (
            <li key={refund.id}>
              <LinkedRow row={refund} unlinkLabel={`Unlink refund ${refund.name}`}
                isSaving={change.isPending} onUnlink={() => save({ kind: "unlink", refundId: refund.id, originalId: transaction.id })} />
            </li>
          ))}
        </ul>
      )}
      {change.isError && (
        <p role="alert" className="text-sm text-destructive">
          {userErrorMessage(change.error, "The refund link could not be changed. Please try again.")}
        </p>
      )}
    </section>
  );
}
