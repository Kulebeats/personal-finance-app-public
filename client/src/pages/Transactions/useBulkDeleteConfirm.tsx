import { useState, type ReactNode } from "react";
import { ConfirmActionDialog } from "@/components/ConfirmActionDialog";

const transactionsLabel = (count: number) => `${count} ${count === 1 ? "transaction" : "transactions"}`;

/**
 * Bulk delete on the Transactions page (toolbar button and keyboard shortcut)
 * confirms in the app's dialog (NEW-37). The selection is frozen when the
 * dialog opens. The original selection identifies those requests and lets
 * settlement clear that selection only while it is still current.
 */
export function useBulkDeleteConfirm(
  selectedIds: ReadonlySet<string>,
  onDelete: (selection: ReadonlySet<string>) => void,
): { request: () => void; dialog: ReactNode } {
  const [pendingSelection, setPendingSelection] = useState<ReadonlySet<string> | null>(null);

  const request = () => {
    if (selectedIds.size > 0) setPendingSelection((current) => current ?? selectedIds);
  };

  const label = transactionsLabel(pendingSelection?.size ?? 0);
  const dialog = (
    <ConfirmActionDialog
      open={pendingSelection !== null}
      onOpenChange={(open) => { if (!open) setPendingSelection(null); }}
      title={`Delete ${label}?`}
      description="Deletion is permanent and cannot be undone."
      confirmLabel={`Delete ${label}`}
      onConfirm={() => { if (pendingSelection) onDelete(pendingSelection); }}
    />
  );
  return { request, dialog };
}
