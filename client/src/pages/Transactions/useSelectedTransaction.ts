import { useCallback, useState } from "react";
import type { TransactionWithDetails } from "@/features/transactions";
import { useUpdateTransaction } from "@/hooks/useTransactions";

/**
 * The transaction open in the details window, and its quick edits. An edit shows
 * at once; if it is refused, the window goes back to the stored values, so an
 * unsaved note or category never looks saved and can be tried again.
 */
export function useSelectedTransaction() {
  const { mutateAsync } = useUpdateTransaction();
  const [selectedTransaction, setSelectedTransaction] = useState<TransactionWithDetails | null>(null);

  const handleUpdateTransaction = useCallback((id: string, updates: Record<string, unknown>) => {
    const before = selectedTransaction?.id === id ? selectedTransaction : null;
    // useUpdateTransaction has already told the member why it failed.
    mutateAsync({ id, data: updates }).catch(() => {
      if (!before) return;
      const keys = Object.keys(updates) as Array<keyof TransactionWithDetails>;
      const stored = Object.fromEntries(keys.map((key) => [key, before[key]]));
      setSelectedTransaction((open) => (open?.id === id ? { ...open, ...stored } : open));
    });
    if (before) setSelectedTransaction((open) => (open?.id === id ? { ...open, ...updates } : open));
  }, [mutateAsync, selectedTransaction]);

  return { selectedTransaction, setSelectedTransaction, handleUpdateTransaction };
}
