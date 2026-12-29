import { useContext, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { hashKey, QueryClientContext } from "@tanstack/react-query";
import { accountKeys, useAccounts } from "@/hooks/useAccounts";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import type { Account } from "@/lib/api";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";

type Choice = { id: string | null; lost: boolean };
export type GrzEntryDraft = { dialog: object | null; operation: OperationLifetime | null; unchanged: () => boolean };
type Entry = { dialog: object; choice: Choice; operation: OperationLifetime | null; sameDraft: () => boolean };
type ReadSource = {
  data?: Account[];
  status?: "pending" | "success" | "error";
  isError?: boolean;
  isLoading?: boolean;
  fetchStatus?: "idle" | "fetching" | "paused";
  isInvalidated?: boolean;
};

function availableAccounts(rows: Account[], operation: OperationLifetime | null) {
  const origin = operation?.expectations;
  return rows.filter(account => account && typeof account.id === "string" && account.id &&
    account.currency === "ZMW" && account.isAsset === true && !account.isArchived && !account.isHidden &&
    !account.deletedAt && (!origin?.household || account.householdId === origin.household) &&
    (!account.isPrivate || (!!origin?.subject && account.ownerUserId === origin.subject)));
}

const connect = (notify: () => void) => subscribeHouseholdConnectivity(notify);

export function useGrzEntryAccounts(
  open: boolean, optional: boolean, onOpenChange?: (open: boolean) => void, onSuccess?: () => void,
) {
  const observer = useAccounts(undefined, open);
  const client = useContext(QueryClientContext);
  const hash = client ? hashKey(accountKeys.list()) : undefined;
  const operation = captureOperationLifetime();
  const owner = useRef(operation);
  const online = useSyncExternalStore(connect, isHouseholdActionOnline, isHouseholdActionOnline);
  const dialog = useRef<object | null>(null);
  const active = useRef<Entry | null>(null);
  const mounted = useRef(false);
  const callbacks = useRef({ onOpenChange, onSuccess });
  const latestObserver = useRef<ReadSource>(observer);
  const needsRead = useRef(false);
  const [, updateRead] = useReducer(count => count + 1, 0);
  const [choice, setChoice] = useState<Choice>({ id: null, lost: false });
  const selected = useRef(choice);

  function updateChoice(next: Choice) {
    selected.current = next;
    setChoice(next);
  }

  function read(standalone: ReadSource = latestObserver.current) {
    const cache = client?.getQueryCache();
    const source: ReadSource | undefined = hash ? cache?.get<Account[]>(hash)?.state : standalone;
    const rows = source?.data;
    const data = Array.isArray(rows) && rows.every(account => account && typeof account.id === "string" &&
      typeof account.name === "string") ? rows : undefined;
    const failed = source?.status === "error" || source?.isError === true || (source?.status === "success" && !data);
    const withdrawn = failed || source?.fetchStatus === "paused" || needsRead.current;
    const checking = source?.fetchStatus === "fetching" || source?.fetchStatus === "paused" || source?.isLoading;
    const phase = checking ? "waiting" : withdrawn ? "failed" : data && !source?.isInvalidated ? "ready" : "waiting";
    return { phase, withdrawn, accounts: data && !withdrawn ? availableAccounts(data, operation) : undefined } as const;
  }

  function retireMissingChoice(snapshot: ReturnType<typeof read>) {
    const { id } = selected.current;
    if (id && (snapshot.withdrawn || (snapshot.accounts && !snapshot.accounts.some(account => account.id === id)))) {
      updateChoice({ id: null, lost: true });
    }
  }

  useLayoutEffect(() => {
    if (owner.current !== operation) {
      owner.current = operation;
      if (selected.current.id) updateChoice({ id: null, lost: true });
    }
    dialog.current = open ? {} : null;
    return () => { dialog.current = null; };
  }, [open, operation]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useLayoutEffect(() => {
    latestObserver.current = observer;
    callbacks.current = { onOpenChange, onSuccess };
    if (!hash) retireMissingChoice(read());
  });

  useLayoutEffect(() => {
    if (!client || !hash) return;
    const cache = client.getQueryCache();
    const sample = (fresh: boolean) => {
      if (fresh) needsRead.current = false;
      const snapshot = read();
      needsRead.current ||= snapshot.withdrawn;
      retireMissingChoice(snapshot);
    };
    sample(false);
    return cache.subscribe(event => {
      if (event.query.queryHash !== hash) return;
      if (event.type === "removed") needsRead.current = true;
      if (event.type !== "updated" && event.type !== "removed" && event.type !== "added") return;
      sample(event.type === "updated" && event.action.type === "success" && !event.action.manual);
      updateRead();
    });
  }, [client, hash, operation]);

  function validChoice(id: string | null) {
    if (id !== selected.current.id || selected.current.lost) return false;
    if (id === null) return optional;
    const snapshot = read();
    return snapshot.phase === "ready" && snapshot.accounts?.some(account => account.id === id) === true;
  }

  function belongs(entry: Entry) {
    return mounted.current && active.current === entry && captureOperationLifetime() === entry.operation &&
      entry.operation?.active !== false;
  }

  function current(entry: Entry) {
    return belongs(entry) && dialog.current === entry.dialog && selected.current === entry.choice;
  }

  function changeOpen(next: boolean) {
    if (!mounted.current) return;
    dialog.current = next ? dialog.current ?? {} : null;
    callbacks.current.onOpenChange?.(next);
  }

  const snapshot = read(observer);
  const accounts = snapshot.accounts ?? [];
  const linkedReady = snapshot.phase === "ready" && accounts.some(account => account.id === choice.id);
  return {
    accounts, online, phase: snapshot.phase, choice,
    blocked: !online || choice.lost || (choice.id ? !linkedReady : !optional && (snapshot.phase !== "ready" || !accounts.length)),
    retry() {
      if (isHouseholdActionOnline() && operation === captureOperationLifetime() && operation?.active !== false &&
          read().phase === "failed") void observer.refetch?.();
    },
    select(id: string | null) {
      if (id === "" || !dialog.current || operation !== captureOperationLifetime()) return false;
      if (id) {
        const live = read();
        if (live.phase !== "ready" || !live.accounts?.some(account => account.id === id)) return false;
      } else if (!optional) return false;
      updateChoice({ id, lost: false });
      return true;
    },
    captureDraft(getValues: () => object): GrzEntryDraft {
      const values = JSON.stringify(getValues());
      return { dialog: dialog.current, operation, unchanged: () => values === JSON.stringify(getValues()) };
    },
    begin(id: string | null, draft: GrzEntryDraft) {
      if (!mounted.current || !dialog.current || dialog.current !== draft.dialog || active.current ||
          captureOperationLifetime() !== draft.operation ||
          draft.operation?.active === false || !isHouseholdActionOnline() || !validChoice(id) || !draft.unchanged()) return null;
      const entry = { dialog: dialog.current, choice: selected.current, operation: draft.operation, sameDraft: draft.unchanged };
      active.current = entry;
      return entry;
    },
    canSend(id: string | null) {
      const entry = active.current;
      return !!entry && current(entry) && validChoice(id) && entry.sameDraft();
    },
    acknowledge(entry: Entry, reset: () => void) {
      if (!belongs(entry) || !entry.sameDraft()) return;
      const closeOriginal = current(entry);
      updateChoice({ id: null, lost: false });
      reset();
      if (closeOriginal && belongs(entry) && dialog.current === entry.dialog) {
        changeOpen(false);
        if (belongs(entry) && !dialog.current) callbacks.current.onSuccess?.();
      }
    },
    finish(entry: Entry) { if (active.current === entry) active.current = null; },
    hasPending() { return active.current !== null; },
    changeOpen,
  };
}
