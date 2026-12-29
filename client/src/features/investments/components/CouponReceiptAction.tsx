import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { isCanonicalImportDate } from "@shared/import-date";
import { isCurrencyCode } from "@shared/denomination";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useSession } from "@/contexts/SessionContext";
import { accountKeys, useAccounts } from "@/hooks/useAccounts";
import { grzKeys, useMarkGrzPaymentPaid, type GrzBond, type GrzBondPayment } from "@/hooks/useGrzSecurities";
import { useFormat } from "@/hooks/use-format";
import type { Account } from "@/lib/api";
import { householdCalendarToday } from "@/lib/calendarZone";
import { moneyValueToDecimal } from "@/lib/money";
import { captureOperationLifetime, subscribeOperationLifetimeRetirement, type OperationLifetime } from "@/lib/operation-lifetime";
import { isValuationMoney } from "../holding-valuation";

const MONEY = /^-?\d+(?:\.\d{1,2})?$/;
const WRITERS = ["owner", "admin", "member"];

function isBondMoney(value: unknown): value is { amount: `${number}`; currency: "ZMW" } {
  return isValuationMoney(value) && value.currency === "ZMW" && MONEY.test(value.amount);
}

export function formatBondPaymentMoney(value: unknown, format: ReturnType<typeof useFormat>["formatCurrency"], deduction = false) {
  if (!isBondMoney(value) || (deduction && value.amount.startsWith("-"))) return "Not recorded";
  return `${deduction ? "-" : ""}${format(value.amount, value.currency)}`;
}

/** Fingerprint the installment terms for posting or reconciling existing cash. */
function couponTerms(bond: GrzBond, payment: GrzBondPayment) {
  const { grossAmount, withholdingTax, netAmount, paymentDate } = payment;
  if (bond.status !== "active" || payment.status !== "scheduled" || payment.paymentType !== "coupon" ||
      !isCanonicalImportDate(paymentDate) || !isCanonicalImportDate(bond.purchaseDate) ||
      !isCanonicalImportDate(bond.maturityDate) || paymentDate < bond.purchaseDate || paymentDate > bond.maturityDate ||
      !isBondMoney(grossAmount) || !isBondMoney(netAmount) || (withholdingTax !== null && !isBondMoney(withholdingTax))) return null;

  const net = moneyValueToDecimal(netAmount);
  if (net.lte(0)) return null;
  // Only the server can recover a trusted existing receipt without known withholding.
  if (withholdingTax !== null) {
    const withheld = moneyValueToDecimal(withholdingTax);
    if (withheld.lt(0) || !moneyValueToDecimal(grossAmount).minus(withheld).eq(net)) return null;
  }
  return JSON.stringify([bond.accountId, bond.purchaseDate, bond.maturityDate, paymentDate,
    grossAmount.amount, withholdingTax?.amount ?? null, netAmount.amount]);
}

export interface CouponDraft {
  revision: number;
  active: boolean;
  bondId: string;
  paymentId: string;
  terms: string;
  role: string;
  subject: string;
  household: string;
  operation: OperationLifetime;
  client: QueryClient;
  hadBondRead: boolean;
}

let draftRevision = 0;
const pendingReceipts = new WeakMap<OperationLifetime, Set<string>>();
const pendingListeners = new Set<() => void>();
function subscribePending(listener: () => void) {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

function beginReceipt({ operation, paymentId }: CouponDraft) {
  const pending = pendingReceipts.get(operation) ?? new Set<string>();
  if (pending.has(paymentId)) return null;
  pendingReceipts.set(operation, pending);
  pending.add(paymentId);
  pendingListeners.forEach(listener => listener());
  return () => {
    pending.delete(paymentId);
    pendingListeners.forEach(listener => listener());
  };
}

function isLive({ active, operation }: CouponDraft) {
  return active && operation.active && operation === captureOperationLifetime();
}

function termsStillCurrent(draft: CouponDraft) {
  const state = draft.client.getQueryState<{ items: GrzBond[] }>(grzKeys.bonds());
  if (!state) return !draft.hadBondRead;
  if (state.status !== "success" || !Array.isArray(state.data?.items)) return false;
  const bond = state.data.items.find(row => row.id === draft.bondId);
  const payment = bond?.payments?.find(row => row.id === draft.paymentId);
  return !!bond && !!payment && couponTerms(bond, payment) === draft.terms;
}

interface ActionProps {
  bond: GrzBond;
  payment: GrzBondPayment;
  today: string;
  draft: CouponDraft | null;
  setDraft: Dispatch<SetStateAction<CouponDraft | null>>;
}

export function CouponReceiptAction({ bond, payment, today, draft, setDraft }: ActionProps) {
  const { status, lifetime } = useSession();
  const operation = lifetime?.operation;
  const active = useSyncExternalStore(subscribeOperationLifetimeRetirement,
    () => !!operation?.active && operation === captureOperationLifetime(), () => false);
  const session = active && status?.state === "ready" && WRITERS.includes(status.household.role) &&
    operation?.expectations?.subject === status.subject.id &&
    operation.expectations.household === status.household.id && lifetime ? { status, lifetime } : null;
  const belongsHere = draft?.bondId === bond.id && draft.paymentId === payment.id ? draft : null;
  const terms = couponTerms(bond, payment);
  const due = payment.paymentDate <= today;
  const review = belongsHere?.active && session && terms === belongsHere.terms && due &&
    session.lifetime.operation === belongsHere.operation && session.lifetime.client === belongsHere.client &&
    session.status.household.role === belongsHere.role ? belongsHere : null;
  const closeReview = useCallback(() => {
    setDraft(current => current === review ? null : current);
  }, [review, setDraft]);

  useLayoutEffect(() => {
    if (!belongsHere) return;
    const close = () => setDraft(current => current === belongsHere ? null : current);
    if (!review) close();
    return close;
  }, [belongsHere, review, setDraft]);

  if (!session || bond.status !== "active" || payment.status !== "scheduled") return null;

  return (
    <Popover open={review !== null} onOpenChange={next => {
      if (!next && belongsHere) setDraft(current => current === belongsHere ? null : current);
      if (!next || !due || !terms) return;
      const { subject, household } = session.status;
      const { operation, client } = session.lifetime;
      const opening = {
        revision: ++draftRevision, active: true,
        bondId: bond.id, paymentId: payment.id, terms, role: household.role, subject: subject.id,
        household: household.id, operation, client, hadBondRead: !!client.getQueryState(grzKeys.bonds()),
      };
      if (isLive(opening) && termsStillCurrent(opening)) setDraft(opening);
    }}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="outline" disabled={!due || !terms}>Mark Paid</Button>
      </PopoverTrigger>
      {!terms && <p className="mt-1 text-xs text-muted-foreground">Coupon terms unavailable.</p>}
      {terms && !due && <p className="mt-1 text-xs text-muted-foreground">Coupon is not due yet.</p>}
      <PopoverContent className="max-h-[70vh] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto" align="end">
        {review && <CouponReceiptForm key={review.revision} draft={review} payment={payment} close={closeReview} />}
      </PopoverContent>
    </Popover>
  );
}

function visibleAccounts(rows: Account[], draft: CouponDraft) {
  return rows.filter(account => account && typeof account.id === "string" && account.id !== "" &&
    typeof account.name === "string" && account.householdId === draft.household && !account.isArchived &&
    !account.isHidden && !account.deletedAt &&
    (account.isPrivate === false || (account.isPrivate === true && account.ownerUserId === draft.subject)));
}

function latestAccounts(draft: CouponDraft) {
  const state = draft.client.getQueryState<Account[]>(accountKeys.list());
  return state?.status === "success" && state.fetchStatus !== "paused" && Array.isArray(state.data)
    ? visibleAccounts(state.data, draft) : null;
}

function CouponReceiptForm({ draft, payment, close }: {
  draft: CouponDraft;
  payment: GrzBondPayment;
  close: () => void;
}) {
  const { formatCurrency } = useFormat();
  const accounts = useAccounts();
  const accountLabel = useId();
  const selected = useRef<{ id: string } | null>(null);
  const admitted = useRef<typeof selected.current>(null);
  const mounted = useRef(false);
  const markPaid = useMarkGrzPaymentPaid(target => admitted.current === selected.current && canConfirm(target));
  const [accountId, setAccountId] = useState("");
  const [failed, setFailed] = useState(false);
  const pending = useSyncExternalStore(subscribePending, () =>
    pendingReceipts.get(draft.operation)?.has(draft.paymentId) ?? false, () => false);
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline(), () => false);

  const changeAccount = useCallback((id: string) => {
    selected.current = id ? { id } : null;
    setAccountId(id);
    setFailed(false);
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    const unsubscribe = draft.client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[0] === "grz" && query.queryKey[1] === "bonds" && !termsStillCurrent(draft)) {
        close();
      }
      if (query.queryKey[0] === "accounts" && selected.current &&
          !latestAccounts(draft)?.some(row => row.id === selected.current?.id && row.currency === "ZMW")) changeAccount("");
    });
    return () => { mounted.current = false; unsubscribe(); };
  }, [changeAccount, close, draft]);

  function canConfirm(target: string) {
    return target === selected.current?.id && mounted.current && isLive(draft) &&
      onlineManager.isOnline() && navigator.onLine && payment.paymentDate <= householdCalendarToday() &&
      termsStillCurrent(draft) && !!latestAccounts(draft)?.some(row => row.id === target && row.currency === "ZMW");
  }

  async function confirm() {
    const choice = selected.current;
    if (!choice || !canConfirm(choice.id)) return;
    const finish = beginReceipt(draft);
    if (!finish) return;
    admitted.current = choice;
    setFailed(false);
    try {
      await markPaid.mutateAsync({ id: draft.paymentId, accountId: choice.id });
      if (mounted.current && isLive(draft)) close();
    } catch {
      if (mounted.current && isLive(draft)) setFailed(true);
    } finally {
      admitted.current = null;
      finish();
    }
  }

  const waiting = accounts.isPending || accounts.isLoading || accounts.fetchStatus === "paused";
  const readFailed = accounts.isError || accounts.error || (!waiting && !Array.isArray(accounts.data));
  const rows = !waiting && !readFailed && Array.isArray(accounts.data) ? visibleAccounts(accounts.data, draft) : [];
  const eligibleAccount = rows.some(row => row.id === accountId && row.currency === "ZMW");

  return (
    <div className="space-y-3 text-left [overflow-wrap:anywhere]">
      <h4 className="font-medium">Confirm Payment</h4>
      <p className="text-sm text-muted-foreground">
        {payment.withholdingTax === null
          ? "Withholding is not recorded. Select the original account to reconcile already posted coupon income of"
          : "Select account to deposit"} {formatBondPaymentMoney(payment.netAmount, formatCurrency)}
      </p>
      <p className="text-sm text-muted-foreground">Only ZMW accounts can receive coupon income.</p>
      {readFailed ? (
        <div role="alert" className="space-y-2">
          <p>Unable to load accounts</p>
          <Button type="button" variant="outline" size="sm" disabled={accounts.fetchStatus !== "idle"}
            onClick={() => { void accounts.refetch(); }}>Try again</Button>
        </div>
      ) : waiting ? (
        <p role="status">{accounts.fetchStatus === "paused" ? "Waiting for connection…" : "Loading accounts…"}</p>
      ) : (
        <>
          {!rows.some(row => row.currency === "ZMW") && <p>No eligible ZMW accounts found.</p>}
          {rows.length > 0 && (
            <div className="grid gap-2">
              <Label htmlFor={accountLabel}>Account</Label>
              <Select value={eligibleAccount ? accountId : ""} disabled={pending}
                onValueChange={id => {
                  if (isLive(draft) && latestAccounts(draft)?.some(row => row.id === id && row.currency === "ZMW")) changeAccount(id);
                }}>
                <SelectTrigger id={accountLabel}><SelectValue placeholder="Select account" /></SelectTrigger>
                <SelectContent>
                  {rows.map(account => {
                    const balance = typeof account.balance === "string" && MONEY.test(account.balance) && isCurrencyCode(account.currency)
                      ? formatCurrency(account.balance as `${number}`, account.currency) : "Balance unavailable";
                    return <SelectItem key={account.id} value={account.id} disabled={account.currency !== "ZMW"}>
                      {account.name} ({balance})
                    </SelectItem>;
                  })}
                </SelectContent>
              </Select>
            </div>
          )}
        </>
      )}
      {failed && (
        <p role="alert">Unable to confirm income. Check the payment and account activity before retrying with the original account.</p>
      )}
      {!online && <p role="status">Reconnect to confirm income.</p>}
      <Button type="button" className="w-full" disabled={!eligibleAccount || pending || !online} onClick={() => { void confirm(); }}>
        {pending && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
        Confirm Income
      </Button>
    </div>
  );
}
