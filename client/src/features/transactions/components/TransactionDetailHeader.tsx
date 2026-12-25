/**
 * Header action bar of the transaction detail modal: edit, review toggle,
 * mark recurring, duplicate, split, close. Extracted from
 * TransactionDetailModal; the review mutation and the duplicate hook stay in
 * the modal and are passed in.
 */

import { X, Check, ArrowRight, Copy, Scissors, Pencil } from "lucide-react";
import { cn } from "@/lib/utils";
import type { useReviewTransaction } from "@/hooks/useTransactions";
import type { useDuplicateTransaction } from "../hooks/useDuplicateTransaction";
import type { TransactionWithDetails } from "../types";

interface TransactionDetailHeaderProps {
  transaction: TransactionWithDetails;
  reviewMutation: ReturnType<typeof useReviewTransaction>;
  copy: ReturnType<typeof useDuplicateTransaction>;
  onClose: () => void;
  onOpenRecurring: (transaction: TransactionWithDetails) => void;
  onOpenSplit?: (transaction: TransactionWithDetails) => void;
  onEdit?: (transaction: TransactionWithDetails) => void;
}

export function TransactionDetailHeader({
  transaction,
  reviewMutation,
  copy,
  onClose,
  onOpenRecurring,
  onOpenSplit,
  onEdit,
}: TransactionDetailHeaderProps) {
  return (
    <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/10">
      <div className="flex items-center gap-1">
        {onEdit && transaction.type !== "balance_adjustment" && (
          <button aria-label="Edit transaction" onClick={() => onEdit(transaction)}
            className="p-2 hover:bg-muted rounded-md text-muted-foreground hover:text-foreground">
            <Pencil className="w-4 h-4" />
          </button>
        )}
        <button
          aria-label={
            transaction.reviewedAt
              ? "Mark as Unreviewed"
              : "Mark as Reviewed"
          }
          className="p-2 hover:bg-muted rounded-md text-muted-foreground hover:text-foreground disabled:opacity-50"
          onClick={() =>
            reviewMutation.mutate({
              id: transaction.id,
              reviewed: !transaction.reviewedAt,
            })
          }
          disabled={reviewMutation.isPending}
        >
          <Check
            className={cn(
              "w-4 h-4",
              transaction.reviewedAt && "text-green-500",
            )}
          />
        </button>
        <button
          aria-label="Mark as Recurring"
          className="p-2 hover:bg-muted rounded-md text-muted-foreground hover:text-foreground disabled:opacity-50"
          onClick={() => onOpenRecurring(transaction)}
          disabled={transaction.isRecurring}
        >
          <ArrowRight className="w-4 h-4" />
        </button>
        {copy.canDuplicate && (
          <button
            aria-label={copy.pending ? "Retry pending copy" : "Duplicate Transaction"}
            className="p-2 hover:bg-muted rounded-md text-muted-foreground hover:text-foreground disabled:opacity-50"
            onClick={() => void copy.submit()}
            disabled={!copy.ready || copy.busy || (copy.needsDate && !copy.date)}
          >
            <Copy className="w-4 h-4" />
          </button>
        )}
        {/* The server refuses to split one side of a transfer. */}
        {onOpenSplit && transaction.type !== "transfer" && (
          <button
            aria-label="Split Transaction"
            className="p-2 hover:bg-muted rounded-md text-muted-foreground hover:text-foreground"
            onClick={() => onOpenSplit(transaction)}
          >
            <Scissors className="w-4 h-4" />
          </button>
        )}
      </div>
      <button
        aria-label="Close"
        onClick={onClose}
        className="p-2 hover:bg-muted rounded-md text-muted-foreground hover:text-foreground"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
