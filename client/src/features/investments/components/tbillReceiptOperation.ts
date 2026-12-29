import { type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { accountKeys } from "@/hooks/useAccounts";
import { grzKeys } from "@/hooks/useGrzSecurities";
import { investmentKeys } from "@/hooks/investments/keys";
import { transactionKeys } from "@/hooks/useTransactions";
import { requestStepUp } from "@/lib/api";
import { clearCsrfToken, getCsrfToken } from "@/lib/csrf";
import { assertOperationLifetime, captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import { matchesTBillReceipt, type TBillReceiptRequest } from "./tbillReceiptEvidence";

export type ReceiptAttempt = {
  readonly body: TBillReceiptRequest;
  readonly termsKey: string;
  readonly phase: "sending" | "uncertain" | "rejected" | "confirmed";
};

function createReceiptStore() {
  let attempt: ReceiptAttempt | null = null;
  const listeners = new Set<() => void>();
  return {
    read: () => attempt,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: ReceiptAttempt | null) {
      attempt = next;
      listeners.forEach(listener => listener());
    },
  };
}

export type ReceiptStore = ReturnType<typeof createReceiptStore>;
const receipts = new WeakMap<OperationLifetime, Map<string, ReceiptStore>>();

export function receiptStore(lifetime: OperationLifetime, billId: string): ReceiptStore {
  let bills = receipts.get(lifetime);
  if (!bills) { bills = new Map(); receipts.set(lifetime, bills); }
  const existing = bills.get(billId);
  if (existing) return existing;
  const store = createReceiptStore();
  bills.set(billId, store);
  return store;
}

const affectedReports = ["netWorth", "cashflow", "spending", "annual", "sankey", "income", "savingsRate", "transactions"];

export function refreshReceiptReads(client: QueryClient, lifetime: OperationLifetime) {
  const affected: QueryFilters[] = [
    { queryKey: grzKeys.tbills() }, { queryKey: accountKeys.all }, { queryKey: transactionKeys.all },
    { queryKey: investmentKeys.transactionsRoot() },
    { predicate: ({ queryKey: [root, report] }) => root === "reports" && affectedReports.includes(String(report)) },
  ];
  // A first read started before settlement can otherwise be reused by invalidation.
  void Promise.allSettled(affected.map(filter => client.cancelQueries(filter))).then(() => {
    if (lifetime !== captureOperationLifetime() || !lifetime.active) return;
    void Promise.allSettled(affected.map(filter => client.invalidateQueries(filter)));
  });
}

export class ReceiptRejected extends Error {}

// Keep the signed Response and recheck the draft after CSRF and step-up waits.
export async function postTBillReceipt(
  billId: string, attempt: ReceiptAttempt, lifetime: OperationLifetime,
  beforeSend: () => void, setDispatched: (dispatched: boolean) => void,
): Promise<void> {
  const send = async () => {
    beforeSend();
    const token = await getCsrfToken();
    assertOperationLifetime(lifetime);
    beforeSend();
    setDispatched(true);
    return protectedFetch(`/api/grz/tbills/${billId}/confirm-receipt`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-csrf-token": token },
      body: JSON.stringify(attempt.body),
    }, lifetime);
  };
  const errorBody = (res: Response) => res.clone().json().catch(() => null);
  let response = await send();
  if (response.status === 403 && (await errorBody(response))?.error?.code === "CSRF_INVALID") {
    setDispatched(false);
    assertOperationLifetime(lifetime);
    beforeSend();
    clearCsrfToken();
    response = await send();
  }
  if (response.status === 401) {
    const body = await errorBody(response);
    if (body?.error?.code === "STEP_UP_REQUIRED") {
      setDispatched(false);
      assertOperationLifetime(lifetime);
      beforeSend();
      if (!await requestStepUp(body.level ?? "SETTINGS")) throw new ReceiptRejected();
      response = await send();
    }
  }
  assertOperationLifetime(lifetime);
  if ([400, 403, 404, 409, 422].includes(response.status)) throw new ReceiptRejected();
  if (response.status !== 200) throw new Error("Unconfirmed Treasury bill receipt");
  const result = await response.json();
  assertOperationLifetime(lifetime);
  if (result?.success !== true ||
      !matchesTBillReceipt(result.data, billId, attempt.body, attempt.termsKey, lifetime.expectations?.household)) {
    throw new Error("Unconfirmed Treasury bill receipt");
  }
}
