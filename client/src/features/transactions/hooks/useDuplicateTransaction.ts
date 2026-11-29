import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useCreateTransaction } from "@/hooks/useTransactions";
import { generateIdempotencyKey, type Transaction } from "@/lib/api";
import { captureOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";
import {
  claimOrdinaryDraft, completeOrdinaryDraft, ordinaryDraftRequest, ordinaryDraftState,
  prepareOrdinaryDraft, releaseOrdinaryDraft, sendOrdinaryDraft,
} from "@/lib/ordinary-transaction-draft";
import { duplicateTransaction } from "../utils/export";

export function useDuplicateTransaction(transaction: Transaction | null, onClose: () => void) {
  const { mutateAsync } = useCreateTransaction();
  const lifetime = captureOperationLifetime();
  const id = transaction?.id;
  const view = useRef<symbol | null>(null);
  const inFlight = useRef<symbol | null>(null);
  const [busy, setBusy] = useState(false);
  const [date, setDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    view.current = Symbol();
    setDate("");
    setError(null);
    return () => { view.current = null; };
  }, [id, lifetime]);

  const { pending, canRetryOriginal } = ordinaryDraftState(lifetime, "duplicate");
  const needsDate = pending && !canRetryOriginal;
  const canDuplicate = transaction?.type === "income" || transaction?.type === "expense";

  const submit = async () => {
    const type = transaction?.type;
    const opened = view.current;
    if (!transaction || (type !== "income" && type !== "expense") || !opened || inFlight.current) return;
    const isCurrent = () => view.current === opened && captureOperationLifetime() === lifetime;
    const assertCurrent = () => { if (!isCurrent()) throw new StaleOperationError(); };

    let claim: ReturnType<typeof claimOrdinaryDraft> | undefined;
    try {
      assertCurrent();
      claim = claimOrdinaryDraft(lifetime);
      inFlight.current = claim.token;
      setBusy(true);
      setError(null);
      const target = { kind: "duplicate", sourceId: transaction.id } as const;
      const earlier = ordinaryDraftState(lifetime, "duplicate");
      const original = ordinaryDraftRequest(lifetime, target);
      if (earlier.canRetryOriginal && !original) {
        throw new Error("Open the original transaction to retry its pending copy.");
      }
      if (earlier.pending && !original && !date) {
        throw new Error("Enter the date used for the first copy attempt.");
      }
      const prepared = original ?? await prepareOrdinaryDraft(
        lifetime, { ...duplicateTransaction(transaction, earlier.pending ? date : undefined), type }, undefined,
        generateIdempotencyKey, [], assertCurrent, target,
      );
      const result = await sendOrdinaryDraft(prepared, claim, mutateAsync, assertCurrent);
      if (!result?.transaction?.id) throw new Error("The saved copy could not be confirmed.");
      // An acknowledgement can settle its own copy even if its modal closed.
      // Only the view that initiated it may close or announce success.
      completeOrdinaryDraft(prepared);
      if (isCurrent()) {
        toast.success(`Duplicated "${transaction.name}"`);
        onClose();
      }
    } catch (failure) {
      if (!(failure instanceof StaleOperationError) && isCurrent()) {
        setError(failure instanceof Error ? failure.message : "Failed to duplicate transaction");
      }
    } finally {
      if (claim) {
        releaseOrdinaryDraft(claim);
        if (inFlight.current === claim.token) {
          inFlight.current = null;
          if (view.current) setBusy(false);
        }
      }
    }
  };

  return { canDuplicate, pending, needsDate, date, setDate, error, busy, submit };
}
