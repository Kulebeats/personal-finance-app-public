import { useCallback, useRef, useState } from "react";
import type { TransactionWithDetails } from "@/features/transactions";
import { useUpdateTransaction } from "@/hooks/useTransactions";

/** One field's unanswered edits: what the server is known to hold, and how the newest edit went. */
interface FieldEdits {
  stored: unknown;
  storedBy: number;
  newest: number;
  newestRefused: boolean;
  pending: number;
}

/**
 * The transaction open in the details window, and its quick edits. An edit shows
 * at once; if it is refused, the window goes back to the stored values, so an
 * unsaved note or category never looks saved and can be tried again. Edits can
 * overlap, so an older refusal never replaces a newer edit of the same field.
 * A window opened again shows the stored values, so an edit from before it can only
 * add its accepted value, and never over a newer edit.
 */
export function useSelectedTransaction() {
  const { mutateAsync } = useUpdateTransaction();
  const [selectedTransaction, setSelectedTransaction] = useState<TransactionWithDetails | null>(null);
  const edits = useRef<ReadonlyMap<string, FieldEdits>>(new Map());
  const lastEdit = useRef(0);
  const opening = useRef(0);
  const openId = useRef<string | null>(null);
  /** The newest edit each field of this opening shows. */
  const shownBy = useRef<ReadonlyMap<string, number>>(new Map());

  const openTransaction = useCallback((transaction: TransactionWithDetails | null) => {
    opening.current += 1;
    openId.current = transaction?.id ?? null;
    edits.current = new Map();
    shownBy.current = new Map();
    setSelectedTransaction(transaction);
  }, []);

  const handleUpdateTransaction = useCallback((id: string, updates: Record<string, unknown>) => {
    const before = selectedTransaction?.id === id ? selectedTransaction : null;
    const edit = ++lastEdit.current;
    const openedAs = opening.current;
    const fields = before ? Object.keys(updates) as Array<keyof TransactionWithDetails> : [];

    const showEarlierEdit = () => {
      if (openId.current !== id) return;
      const newer = fields.filter((field) => (shownBy.current.get(field) ?? 0) < edit);
      if (newer.length === 0) return;
      shownBy.current = new Map([...shownBy.current, ...newer.map((field): [string, number] => [field, edit])]);
      const accepted = Object.fromEntries(newer.map((field) => [field, updates[field]]));
      setSelectedTransaction((open) => (open?.id === id ? { ...open, ...accepted } : open));
    };

    const settle = (accepted: boolean) => {
      if (opening.current !== openedAs) {
        if (accepted) showEarlierEdit();
        return;
      }
      const next = new Map(edits.current);
      const restored: Record<string, unknown> = {};
      for (const field of fields) {
        const current = next.get(field);
        if (!current) continue;
        const confirms = accepted && edit > current.storedBy;
        const settled: FieldEdits = {
          ...current,
          stored: confirms ? updates[field] : current.stored,
          storedBy: confirms ? edit : current.storedBy,
          newestRefused: current.newestRefused || (!accepted && edit === current.newest),
          pending: current.pending - 1,
        };
        if (settled.newestRefused) restored[field] = settled.stored;
        if (settled.pending === 0) next.delete(field);
        else next.set(field, settled);
      }
      edits.current = next;
      if (Object.keys(restored).length > 0) {
        setSelectedTransaction((open) => (open?.id === id ? { ...open, ...restored } : open));
      }
    };

    if (before) {
      shownBy.current = new Map([...shownBy.current, ...fields.map((field): [string, number] => [field, edit])]);
      edits.current = new Map([...edits.current, ...fields.map((field): [string, FieldEdits] => {
        const current = edits.current.get(field) ?? { stored: before[field], storedBy: 0, pending: 0 };
        return [field, { ...current, newest: edit, newestRefused: false, pending: current.pending + 1 }];
      })]);
    }
    // useUpdateTransaction has already told the member why a refused edit failed.
    mutateAsync({ id, data: updates }).then(() => settle(true), () => settle(false));
    if (before) setSelectedTransaction((open) => (open?.id === id ? { ...open, ...updates } : open));
  }, [mutateAsync, selectedTransaction]);

  return { selectedTransaction, setSelectedTransaction: openTransaction, handleUpdateTransaction };
}
