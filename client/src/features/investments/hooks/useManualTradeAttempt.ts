import { useSyncExternalStore } from "react";
import { MANUAL_TRADE_PREWRITE_REFUSAL } from "@shared/manual-investment-trade";
import { generateIdempotencyKey, type ApiError } from "@/lib/api";
import {
  captureOperationLifetime, subscribeOperationLifetimeRetirement, type OperationLifetime,
} from "@/lib/operation-lifetime";

export type ManualTradeTerms = Readonly<{
  accountId: string;
  holdingId: string;
  securityId: string;
  type: "buy" | "sell";
  transactionDate: string;
  currency: string;
  quantity: string;
  price: string;
  amount: string;
  fees?: string;
}>;

type TradeBody = Readonly<ManualTradeTerms & { idempotencyKey: string }>;
type Attempt = Readonly<{ phase: "sending" | "unconfirmed"; body: TradeBody }>;
type State = Attempt | Readonly<{ phase: "recorded" }> | null;
const recorded = { phase: "recorded" } as const;

function isPrewriteRefusal(error: unknown, key: string): boolean {
  if (!(error instanceof Error)) return false;
  const { status, code, details } = error as ApiError;
  const recognized = (status === 400 && code === "VALIDATION_ERROR") || (status === 409 && code === "CONFLICT");
  return recognized && details !== null && typeof details === "object" &&
    "outcome" in details && details.outcome === MANUAL_TRADE_PREWRITE_REFUSAL &&
    "idempotencyKey" in details && details.idempotencyKey === key;
}

function createStore() {
  let state: State = null;
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(next: State) {
      state = next;
      listeners.forEach(listener => listener());
    },
    retire() {
      state = null;
      listeners.clear();
    },
  };
}

// Holding rows can unmount during a refresh. Retain only the submitted terms,
// in memory and within the verified lifetime that submitted them.
const stores = new WeakMap<OperationLifetime, Map<string, ReturnType<typeof createStore>>>();
const unavailable = createStore();
subscribeOperationLifetimeRetirement(operation => {
  stores.get(operation)?.forEach(store => store.retire());
  stores.delete(operation);
});

function storeFor(operation: OperationLifetime, holdingId: string) {
  if (!operation.active) return unavailable;
  let holdings = stores.get(operation);
  if (!holdings) {
    holdings = new Map();
    stores.set(operation, holdings);
  }
  let store = holdings.get(holdingId);
  if (!store) {
    store = createStore();
    holdings.set(holdingId, store);
  }
  return store;
}

export function useManualTradeAttempt(
  operation: OperationLifetime,
  holdingId: string,
  save: (body: TradeBody) => Promise<unknown>,
) {
  const store = storeFor(operation, holdingId);
  const state = useSyncExternalStore(store.subscribe, store.read, store.read);
  const isCurrent = () => operation.active && captureOperationLifetime() === operation;
  const canStart = () => {
    const previous = store.read();
    return isCurrent() && (!previous || previous.phase === "recorded");
  };

  const dispatch = async (body: TradeBody, retrying: boolean) => {
    const sending = { phase: "sending", body } as const;
    store.publish(sending);
    const ownsRequest = () => isCurrent() && store.read() === sending;
    try {
      await save(body);
      if (!ownsRequest()) return false;
      store.publish(recorded);
      return true;
    } catch (error) {
      if (!ownsRequest()) return false;
      // A refusal during retry cannot resolve the earlier uncertain posting.
      const refused = !retrying && isPrewriteRefusal(error, body.idempotencyKey);
      store.publish(refused ? null : { phase: "unconfirmed", body });
      return false;
    }
  };

  const submit = (terms: ManualTradeTerms) => canStart()
    ? dispatch(Object.freeze({ ...terms, idempotencyKey: generateIdempotencyKey() }), false)
    : Promise.resolve(false);
  const retry = () => {
    const previous = store.read();
    if (!isCurrent() || previous?.phase !== "unconfirmed") return Promise.resolve(false);
    return dispatch(previous.body, true);
  };
  const startAnother = () => {
    if (!isCurrent() || store.read()?.phase !== "unconfirmed") return false;
    store.publish(null);
    return true;
  };

  return { state, isCurrent, canStart, submit, retry, startAnother };
}
