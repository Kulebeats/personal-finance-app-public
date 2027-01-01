import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { accountKeys, useAccounts } from "@/hooks/useAccounts";
import { grzKeys, type GrzBondPayment } from "@/hooks/useGrzSecurities";
import { transactionKeys, useTransactions } from "@/hooks/useTransactions";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import { apiRequest } from "@/lib/queryClient";
import { generateIdempotencyKey, type Account, type ListTransactionsParams } from "@/lib/api";
import { parseMoneyString } from "@/lib/money";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/contexts/SessionContext";
import type { OperationLifetime } from "@/lib/operation-lifetime";
import { investmentKeys } from "@/hooks/investments/keys";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useHouseholdCalendarToday } from "@/lib/calendarZone";
import { usePrincipalReceiptRead } from "./principalReceiptRead";

const amountPattern = "[0-9]{1,13}(\\.[0-9]{1,2})?";
const amountFormat = new RegExp(`^${amountPattern}$`);
const selectClass = "block w-full rounded-md border bg-background p-2";

type ReceiptList = NonNullable<ReturnType<typeof useTransactions>["data"]>;

function isReceiptList(data: unknown): boolean {
  return data !== null && typeof data === "object" && "transactions" in data && Array.isArray(data.transactions);
}

function eligiblePrincipalAccounts(accounts: Account[] | undefined) {
  return accounts?.filter(account => account?.currency === "ZMW" && account.isAsset === true &&
    typeof account.id === "string" && account.id !== "" &&
    typeof account.name === "string" && !account.isArchived && !account.isHidden && !account.deletedAt) ?? [];
}

function PrincipalReadStatus({ phase, kind, retrying, retry }: {
  phase: "failed" | "paused" | "waiting";
  kind: "accounts" | "receipt search";
  retrying: boolean;
  retry: () => void;
}) {
  if (phase === "failed") return <div role="alert" className="space-y-1 text-sm">
    <p>{kind === "accounts" ? "Unable to load receiving accounts." : "Unable to load matching receipts."}</p>
    <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={retry}>Retry {kind}</Button>
  </div>;
  const message = phase === "paused" ? "Waiting for connection…" : kind === "accounts" ? "Loading receiving accounts…" : "Searching for receipts…";
  return <p role="status" className="text-sm text-muted-foreground">{message}</p>;
}

interface PrincipalRequest {
  operationId: string;
  accountId: string;
  date: string;
  receiptConfirmed: true;
  receivedAmount: { amount: string; currency: "ZMW" };
  fees: { amount: string; currency: "ZMW" };
  receiptTransactionId?: string;
}
interface Attempt { body: PrincipalRequest; editable: boolean; dispatch: number }
// Keep an unacknowledged receipt across dialog and page remounts in this identity lifetime.
const requests = new WeakMap<OperationLifetime, Map<string, Attempt>>();
export function PrincipalReceiptAction({ payment, active }: { payment: GrzBondPayment; active: boolean }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const today = useHouseholdCalendarToday(); // NEW-15: the server bounds receipts by the household's day
  const status = session.status, lifetime = session.lifetime?.operation;
  if (status?.state !== "ready" || !lifetime?.active || !["owner", "admin", "member"].includes(status.household.role)) return null;
  let attempts = requests.get(lifetime);
  if (!attempts) { attempts = new Map(); requests.set(lifetime, attempts); }
  const previous = attempts.has(payment.id);
  if (!previous && (!active || payment.status !== "scheduled")) return null;
  return <Popover key={lifetime.id} open={open} onOpenChange={setOpen}><PopoverTrigger asChild>
    <Button size="sm" variant="outline" disabled={!previous && payment.paymentDate > today}>
      {previous ? "Review principal receipt" : "Record principal"}
    </Button>
  </PopoverTrigger><PopoverContent className="max-h-[70vh] w-80 overflow-y-auto">
    <PrincipalReceiptForm payment={payment} attempts={attempts} lifetime={lifetime} />
  </PopoverContent></Popover>;
}

function PrincipalReceiptForm({ payment, attempts, lifetime }: { payment: GrzBondPayment; attempts: Map<string, Attempt>; lifetime: OperationLifetime }) {
  const client = useQueryClient();
  const accounts = useAccounts();
  const { toast } = useToast();
  const today = useHouseholdCalendarToday();
  const [accountId, setAccount] = useState("");
  const [date, setDate] = useState("");
  const [amount, setAmount] = useState("");
  const [fees, setFees] = useState("0.00");
  const [mode, setMode] = useState("");
  const [receipt, setReceipt] = useState("");
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const chosenAccount = useRef("");
  const chosenReceipt = useRef("");
  const attempt = attempts.get(payment.id);
  const accountRead = usePrincipalReceiptRead(client, accountKeys.list?.(), accounts, Array.isArray, data => {
    if (!attempts.has(payment.id) && !confirmed && chosenAccount.current &&
        !eligiblePrincipalAccounts(data).some(row => row.id === chosenAccount.current)) {
      changeAccount("");
      clearMatches();
    }
  });
  const destinations = eligiblePrincipalAccounts(accountRead.data);
  const accountAvailable = destinations.some(row => row.id === accountId);
  const expectedAmount = amountFormat.test(amount) ? parseMoneyString(amount).toFixed(2) : null;
  const listEnabled = mode === "existing" && accountAvailable && !!date && expectedAmount !== null;
  const receiptParams: ListTransactionsParams = { accountId, type: "income", startDate: date, endDate: date, offset, limit: 50 };
  const receipts = useTransactions(receiptParams, { enabled: listEnabled });
  const receiptRead = usePrincipalReceiptRead(client, listEnabled ? transactionKeys.list?.(receiptParams) : undefined,
    receipts, isReceiptList, data => {
      if (!attempts.has(payment.id) && !confirmed && chosenReceipt.current &&
          !matchingReceipts(data).some(row => row.id === chosenReceipt.current)) changeReceipt("");
    });
  const matches = listEnabled ? matchingReceipts(receiptRead.data) : [];

  function matchingReceipts(data: ReceiptList | undefined) {
    if (expectedAmount === null) return [];
    return data?.transactions.filter(row => row?.type === "income" && typeof row.id === "string" && row.id !== "" &&
      typeof row.name === "string" && row.accountId === accountId && row.date === date &&
      row.amount?.currency === "ZMW" && row.amount.amount === expectedAmount && (row.currency === undefined || row.currency === "ZMW") &&
      !row.deletedAt && !row.splits?.length && !row.isPending && row.status !== "pending") ?? [];
  }

  function canSubmit(accountData: Account[] | undefined, receiptData: ReceiptList | undefined) {
    return eligiblePrincipalAccounts(accountData).some(row => row.id === accountId) && !!date &&
      expectedAmount !== null && amountFormat.test(fees) &&
      (mode === "new" || (mode === "existing" && matchingReceipts(receiptData).some(row => row.id === receipt)));
  }
  const save = useMutation({
    mutationFn: async ({ body }: { body: PrincipalRequest; dispatch: number }) => {
      const response = await apiRequest("POST", `/api/grz/payments/${payment.id}/pay`, body, lifetime);
      const { data } = await response.json();
      const result = data?.settlement;
      if (result?.operationId === body.operationId && data.id === payment.id) {
        if (response.status === 200 && result.status === "confirmed" && data.status === "paid" && result.pendingReason === null &&
            typeof result.cashTransactionId === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(result.cashTransactionId) &&
            (!body.receiptTransactionId || result.cashTransactionId === body.receiptTransactionId)) return { pending: false };
        if (response.status === 202 && result.status === "pending" && data.status === "scheduled" && result.cashTransactionId === null &&
            ["basis_unavailable", "valuation_unavailable", "coupon_component_unresolved"].includes(result.pendingReason)) return { pending: true, reason: String(result.pendingReason) };
      }
      throw new Error("The repayment result could not be verified. Retry with the same details.");
    },
    onSuccess: (result, submission) => {
      const saved = attempts.get(payment.id);
      if (!lifetime.active || saved?.body !== submission.body || saved.dispatch !== submission.dispatch) return;
      if (result.pending) {
        saved.editable = true;
        setNotice(result.reason === "basis_unavailable"
          ? "Pending. Record the purchase breakdown from your acquisition statement, then retry."
          : result.reason === "coupon_component_unresolved" ? "Pending. Reconcile the coupon schedule and any separate cash receipt, then retry."
          : `Pending. Record a principal valuation for the contractual maturity date (${payment.paymentDate}), then retry. Keep the date you actually received the cash.`);
        return;
      }
      attempts.delete(payment.id);
      setConfirmed(true);
      setNotice("Principal repayment recorded.");
      toast({ title: "Principal repayment recorded" });
      void client.invalidateQueries({ queryKey: grzKeys.bonds() });
      void client.invalidateQueries({ queryKey: accountKeys.all });
      void client.invalidateQueries({ queryKey: transactionKeys.all });
      void client.invalidateQueries({ queryKey: investmentKeys.transactionsRoot() });
      invalidateReportsForChange(client, "transaction");
      invalidateReportsForChange(client, "account");
    },
    onError: (error: Error & { status?: number }, submission) => {
      const saved = attempts.get(payment.id);
      if (lifetime.active && saved?.body === submission.body && saved.dispatch === submission.dispatch &&
          error.status && [400, 403, 404, 409, 422].includes(error.status)) saved.editable = true;
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (save.isPending || confirmed || chosenAccount.current !== accountId ||
        (mode === "existing" && chosenReceipt.current !== receipt) ||
        !canSubmit(accountRead.current().data, receiptRead.current().data)) return;
    const body: PrincipalRequest = { operationId: generateIdempotencyKey(), accountId, date, receiptConfirmed: true, receivedAmount: { amount, currency: "ZMW" },
      fees: { amount: fees, currency: "ZMW" }, ...(mode === "existing" ? { receiptTransactionId: receipt } : {}) };
    if (attempts.has(payment.id)) return;
    attempts.set(payment.id, { body, editable: false, dispatch: 1 });
    setNotice("");
    save.mutate({ body, dispatch: 1 });
  }
  function changeAccount(id: string) { chosenAccount.current = id; setAccount(id); }
  function changeReceipt(id: string) { chosenReceipt.current = id; setReceipt(id); }
  function clearMatches() { changeReceipt(""); setOffset(0); }
  function resetMatches() { clearMatches(); setNotice(""); }
  if (attempt) return <div className="space-y-2 text-left">
    <p>Principal receipt for ZMW {attempt.body.receivedAmount.amount} on {attempt.body.date}.</p>
    <p>{attempt.body.receiptTransactionId ? "Link the previously selected receipt." : "Record the original cash entry."}</p>
    {notice && <p role="status">{notice}</p>}{save.isError && <p role="alert">{save.error.message}</p>}
    <Button type="button" disabled={save.isPending} onClick={() => { attempt.editable = false; setNotice("");
      save.mutate({ body: attempt.body, dispatch: ++attempt.dispatch }); }}>Retry original receipt</Button>
    {attempt.editable && (
      <Button type="button" variant="outline" onClick={() => {
        attempts.delete(payment.id);
        save.reset();
        changeAccount("");
        resetMatches();
      }}>Review new terms</Button>
    )}
  </div>;
  return <form onSubmit={submit} className="space-y-3 text-left">
    <p>Record the actual repayment of ZMW {payment.grossAmount.amount} principal.</p>
    <fieldset disabled={save.isPending || confirmed} className="space-y-3">
      <label className="block">Receiving account<select required className={selectClass} disabled={!destinations.length}
        value={accountAvailable ? accountId : ""} onChange={event => {
          const id = event.target.value;
          changeAccount(eligiblePrincipalAccounts(accountRead.current().data).some(row => row.id === id) ? id : "");
          resetMatches();
        }}>
        <option value="">Choose a ZMW account</option>{destinations.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select></label>
      {accountRead.phase === "ready"
        ? (!destinations.length && <p>No eligible ZMW accounts found.</p>)
        : <PrincipalReadStatus phase={accountRead.phase} kind="accounts" retrying={accounts.fetchStatus === "fetching"}
          retry={() => { void accounts.refetch(); }} />}
      <label className="block">Receipt date<Input required type="date" min={payment.paymentDate} max={today}
        value={date} onChange={e => { setDate(e.target.value); resetMatches(); }} /></label>
      <label className="block">Cash received (ZMW)<Input required inputMode="decimal" pattern={amountPattern} value={amount}
        onChange={e => { setAmount(e.target.value); resetMatches(); }} /></label>
      <label className="block">Redemption fees (ZMW)<Input required inputMode="decimal" pattern={amountPattern} value={fees}
        onChange={e => { setFees(e.target.value); setNotice(""); }} /></label>
      <label className="block">Cash entry<select required className={selectClass} value={mode}
        onChange={e => { setMode(e.target.value); resetMatches(); }}>
        <option value="">Choose how to record the receipt</option><option value="existing">Link an existing receipt</option>
        <option value="new">Add a new cash entry</option>
      </select></label>
      {mode === "existing" && <div>
        <label>Matching income receipt<select required className={selectClass} disabled={!matches.length}
          value={matches.some(row => row.id === receipt) ? receipt : ""} onChange={event => {
            const id = event.target.value;
            const currentAccount = eligiblePrincipalAccounts(accountRead.current().data).some(row => row.id === accountId);
            changeReceipt(currentAccount && matchingReceipts(receiptRead.current().data).some(row => row.id === id) ? id : "");
          }}>
          <option value="">Choose the receipt</option>{matches.map(row => <option key={row.id} value={row.id}>{row.name} · ZMW {row.amount.amount} · {row.id.slice(-8)}</option>)}
        </select></label>
        {listEnabled && receiptRead.phase === "ready" && !matches.length && <p>No matching receipt on this page.</p>}
        {listEnabled && receiptRead.phase !== "ready" && (
          <PrincipalReadStatus phase={receiptRead.phase} kind="receipt search" retrying={receipts.fetchStatus === "fetching"}
            retry={() => { void receipts.refetch(); }} />
        )}
        {listEnabled && receiptRead.phase === "ready" && offset > 0 && (
          <Button type="button" onClick={() => { changeReceipt(""); setOffset(offset - 50); }}>Previous receipts</Button>
        )}
        {listEnabled && receiptRead.data?.pagination?.hasNext && (
          <Button type="button" onClick={() => { changeReceipt(""); setOffset(offset + 50); }}>Next receipts</Button>
        )}
      </div>}
      <Button type="submit" disabled={save.isPending || confirmed || !canSubmit(accountRead.data, receiptRead.data)}>
        Confirm principal repayment
      </Button>
    </fieldset>
    {save.isError && <p role="alert">{save.error.message}</p>}{notice && <p role="status">{notice}</p>}
  </form>;
}
