/**
 * Transaction Detail Modal Component
 *
 * Slide-over panel showing transaction details with edit capabilities.
 * Fixed: Tags now use IDs instead of names for proper API integration.
 */

import { useState, useEffect, useId, type KeyboardEvent } from "react";
import { Link, useLocation } from "wouter";
import { Repeat } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { format, parseISO } from "date-fns";
import { useCategories } from "@/hooks/useCategories";
import { useReviewTransaction } from "@/hooks/useTransactions";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useDuplicateTransaction } from "../hooks/useDuplicateTransaction";
import { useTransactionTagEditor } from "../hooks/useTransactionTagEditor";
import type { TransactionWithDetails } from "../types";
import { TransactionAmountHeader } from "./TransactionAmountHeader";
import { TransactionDetailHeader } from "./TransactionDetailHeader";
import { TransactionDetailCategory } from "./TransactionDetailCategory";
import { TransactionDetailTags } from "./TransactionDetailTags";
import { TransactionRefundSection } from "./TransactionRefundSection";

// Import directly from the sibling module (not the feature barrel) to avoid
// a circular import back into this file via features/transactions/index.ts.
import { buildTransactionsUrl } from "../transactionFilterParams";

// TODO(audit v2 P2 - linked receipt): this modal has no link to a linked
// receipt. Unlike account/recurring/category, there is no client-visible
// data to link from: `Transaction` (client/src/lib/api.ts) does not carry a
// receiptId, and the relationship is one-directional in the schema
// (pendingReceipts.matchedTransactionId -> transactions.id, no reverse FK
// or index). Wiring this needs either a `GET /transactions/:id` field or a
// dedicated "receipt by transactionId" query before a link can be built -
// out of scope for this client-only deep-link change.

interface TransactionDetailModalProps {
  transaction: TransactionWithDetails | null;
  onClose: () => void;
  onUpdate: (id: string, updates: Record<string, unknown>) => void;
  onOpenRule: (merchant: string, categoryId: string | null, categoryName: string) => void;
  onOpenRecurring: (transaction: TransactionWithDetails) => void;
  onOpenSplit?: (transaction: TransactionWithDetails) => void;
  onEdit?: (transaction: TransactionWithDetails) => void;
  /** @deprecated Use tag hooks internally instead */
  availableTags?: string[];
}

export function TransactionDetailModal({
  transaction,
  onClose,
  onUpdate,
  onOpenRule,
  onOpenRecurring,
  onOpenSplit,
  onEdit,
}: TransactionDetailModalProps) {
  const [, setLocation] = useLocation();
  const { data: categoriesData } = useCategories();
  const categories = categoriesData?.categories || [];

  // Tags: by ID, not name (T-07); see useTransactionTagEditor
  const tagEditor = useTransactionTagEditor(transaction?.id ?? "");

  // Review hook - use dedicated /review endpoint instead of general update
  const reviewMutation = useReviewTransaction();

  const copy = useDuplicateTransaction(transaction, onClose);
  const copyDateId = useId();

  // Focus trap for accessibility
  const modalRef = useFocusTrap<HTMLDivElement>(!!transaction);

  const [categoryId, setCategoryId] = useState(transaction?.categoryId || "");

  // Follow the open transaction, including a refused change being put back
  useEffect(() => {
    setCategoryId(transaction?.categoryId || "");
  }, [transaction?.id, transaction?.categoryId]);

  if (!transaction) return null;

  const displayName = transaction.merchantName || transaction.name || "Unknown";
  const selectedRuleCategory = categories.find((category) => category.id === categoryId);

  const handleCategoryChange = (newCategoryId: string) => {
    setCategoryId(newCategoryId);
    onUpdate(transaction.id, { categoryId: newCategoryId });
  };

  // Audit v2 P2: "View transactions" was a dead button. Route via R8's URL
  // filter contract (transactionFilterParams.ts) to the same category if the
  // transaction has one, else the same account.
  const handleViewTransactions = () => {
    setLocation(
      buildTransactionsUrl(
        transaction.categoryId
          ? { categoryId: transaction.categoryId }
          : { accountId: transaction.accountId },
      ),
    );
  };

  // A menu or question open on top handles its own Escape first. Leaving the
  // notes box saves it, so Escape saves the same way as Done.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (event.target instanceof HTMLElement) event.target.blur();
    onClose();
  };

  return (
    <div
      ref={modalRef}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 bg-black/40 z-50 flex items-stretch justify-end backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="Transaction details"
      aria-describedby="transaction-detail-description"
    >
      <Card className="w-full max-w-lg bg-card shadow-2xl overflow-hidden flex flex-col h-full animate-in slide-in-from-right-10 duration-300 rounded-l-xl">
        <p id="transaction-detail-description" className="sr-only">
          Review and update this transaction, or create a rule using its merchant and category.
        </p>
        {/* Header */}
        <TransactionDetailHeader
          transaction={transaction}
          reviewMutation={reviewMutation}
          copy={copy}
          onClose={onClose}
          onOpenRecurring={onOpenRecurring}
          onOpenSplit={onOpenSplit}
          onEdit={onEdit}
        />

        {/* Content */}
        <div className="p-6 overflow-y-auto flex-1">
          {copy.canDuplicate && (copy.pending || copy.error) && (
            <div className="mb-4 space-y-2 text-sm">
              {copy.needsDate && (
                <>
                  <p>A copy is still unresolved. Enter the date of the first copy attempt to retry it.</p>
                  <Label htmlFor={copyDateId}>Original copy date</Label>
                  <Input id={copyDateId} type="date" value={copy.date} onChange={event => copy.setDate(event.target.value)} disabled={copy.busy} />
                </>
              )}
              {copy.pending && !copy.needsDate && <p>Retry the pending copy using its original details.</p>}
              {copy.error && <p role="alert">{copy.error}</p>}
            </div>
          )}
          {/* Amount Header */}
          <TransactionAmountHeader
            transaction={transaction}
            displayName={displayName}
            onViewTransactions={handleViewTransactions}
          />

          {/* Details */}
          <div className="space-y-6">
            {/* Meta Info */}
            <div className="grid grid-cols-2 gap-4 p-4 bg-muted/20 rounded-lg border border-dashed">
              <div>
                <Label className="text-[10px] uppercase font-bold text-muted-foreground">
                  Date
                </Label>
                <div className="text-sm">
                  {format(parseISO(transaction.date), "MMMM d, yyyy")}
                </div>
              </div>
              <div>
                <Label className="text-[10px] uppercase font-bold text-muted-foreground">
                  Status
                </Label>
                <div className="text-sm">
                  {transaction.reviewedAt ? "Reviewed" : "Pending Review"}
                </div>
              </div>
            </div>

            {/* Audit v2 P2: recurring transactions had no way back to the
                recurring rule that generated them - the "Mark as Recurring"
                button above is disabled once a transaction is recurring, so
                without this link there was no path forward at all. Deep
                link via the same ?ruleId= param the RecurringExpensesWidget
                dashboard widget and Recurring.tsx now share. */}
            {transaction.isRecurring && transaction.recurringTransactionId && (
              <Link
                href={`/recurring?ruleId=${transaction.recurringTransactionId}`}
                className="flex items-center gap-1.5 text-sm text-primary hover:underline w-fit"
              >
                <Repeat className="w-3.5 h-3.5" />
                View recurring rule
              </Link>
            )}

            <TransactionRefundSection transaction={transaction} />

            {/* Category */}
            <TransactionDetailCategory
              categories={categories}
              categoryId={categoryId}
              onCategoryChange={handleCategoryChange}
            />

            {/* Tags - T-07: Use tag objects with IDs instead of names */}
            <TransactionDetailTags editor={tagEditor} />

            {/* Notes */}
            <div className="space-y-2">
              <Label>Notes</Label>
              <Input
                aria-label="Notes"
                defaultValue={transaction.notes || ""}
                placeholder="Add a note..."
                onBlur={(e) => {
                  // Only leaving the box is not a change to save.
                  if (e.target.value === (transaction.notes ?? "")) return;
                  onUpdate(transaction.id, { notes: e.target.value });
                }}
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t flex justify-between">
          <Button
            variant="outline"
            onClick={() =>
              onOpenRule(
                displayName,
                selectedRuleCategory?.id || null,
                selectedRuleCategory?.name || "",
              )
            }
          >
            Create Rule
          </Button>
          <Button onClick={onClose}>Done</Button>
        </div>
      </Card>
    </div>
  );
}
