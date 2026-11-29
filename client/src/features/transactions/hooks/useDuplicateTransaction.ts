import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useCreateTransaction } from "@/hooks/useTransactions";
import { generateIdempotencyKey, type Transaction } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { captureOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";
import {
  claimOrdinaryDraft, completeOrdinaryDraft, identifyOrdinaryDuplicate, OrdinaryDraftBusyError,
  OrdinaryDraftRecoveryError, ordinaryDraftRequest, ordinaryDraftRevision, ordinaryDraftState,
  prepareOrdinaryDraft, releaseOrdinaryDraft, sendOrdinaryDraft, subscribeOrdinaryDraftChanges,
} from "@/lib/ordinary-transaction-draft";
import { duplicateTransaction } from "../utils/export";

export function useDuplicateTransaction(transaction: Transaction | null, onClose: () => void) {
  const { mutateAsync } = useCreateTransaction({ feedback: "caller" });
  const lifetime = captureOperationLifetime();
  const canDuplicate = transaction?.type === "income" || transaction?.type === "expense";
  const id = canDuplicate ? transaction?.id : undefined;
  const view = useRef<symbol | null>(null);
  const inFlight = useRef<symbol | null>(null);
  const [busy, setBusy] = useState(false);
  const [date, setDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [identified, setIdentified] = useState<{
    lifetime: typeof lifetime;
    id: string;
    target: Awaited<ReturnType<typeof identifyOrdinaryDuplicate>>;
  }>();
  useLayoutEffect(() => {
    const opened = Symbol();
    view.current = opened;
    setDate("");
    setError(null);
    setIdentified(undefined);
    if (id && lifetime) {
      void identifyOrdinaryDuplicate(lifetime, id).then(target => {
        if (view.current === opened) setIdentified({ lifetime, id, target });
      }).catch((failure: unknown) => {
        if (view.current === opened && !(failure instanceof StaleOperationError)) {
          setError("The copy could not be prepared. Refresh the page and try again.");
        }
      });
    }
    return () => { view.current = null; };
  }, [id, lifetime]);

  useSyncExternalStore(subscribeOrdinaryDraftChanges, ordinaryDraftRevision, ordinaryDraftRevision);
  const target = identified && identified.id === id && identified.lifetime === lifetime ? identified.target : undefined;
  const recovery = target && ordinaryDraftState(lifetime, target);
  const pending = recovery?.pending ?? false;
  const needsDate = pending && !recovery?.canRetryOriginal;

  const submit = async () => {
    const type = transaction?.type;
    const opened = view.current;
    if (!transaction || (type !== "income" && type !== "expense") || !opened || !target || inFlight.current) return;
    const isCurrent = () => view.current === opened && captureOperationLifetime() === lifetime;
    const assertCurrent = () => { if (!isCurrent()) throw new StaleOperationError(); };

    let claim: ReturnType<typeof claimOrdinaryDraft> | undefined;
    try {
      assertCurrent();
      const earlier = ordinaryDraftState(lifetime, target);
      // If another view settled this copy just before the click, let the UI
      // update its action before a deliberate new copy can be submitted.
      if (earlier.pending !== pending) return;
      claim = claimOrdinaryDraft(lifetime);
      inFlight.current = claim.token;
      setBusy(true);
      setError(null);
      const original = ordinaryDraftRequest(lifetime, target);
      if (earlier.pending && !original && !date) {
        throw new OrdinaryDraftRecoveryError("Enter the date used for the first copy attempt.");
      }
      const prepared = original ?? await prepareOrdinaryDraft(
        lifetime, { ...duplicateTransaction(transaction, earlier.pending ? date : undefined), type }, undefined,
        generateIdempotencyKey, [], assertCurrent, target,
      );
      const result = await sendOrdinaryDraft(prepared, claim, mutateAsync, assertCurrent);
      if (!result?.transaction?.id) throw new OrdinaryDraftRecoveryError("The saved copy could not be confirmed.");
      // An acknowledgement can settle its own copy even if its modal closed.
      // Only the view that initiated it may close or announce success.
      completeOrdinaryDraft(prepared);
      if (isCurrent()) {
        toast.success(`Duplicated "${transaction.name}"`);
        onClose();
      }
    } catch (failure) {
      if (!(failure instanceof StaleOperationError) && isCurrent()) {
        setError(failure instanceof OrdinaryDraftRecoveryError || failure instanceof OrdinaryDraftBusyError
          ? failure.message
          : userErrorMessage(failure, "The transaction copy could not be confirmed. Try again."));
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

  return { canDuplicate, ready: !!target, pending, needsDate, date, setDate, error, busy, submit };
}
