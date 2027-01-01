import { useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  isHouseholdActionOnline, subscribeHouseholdConnectivity, useHouseholdActionMutation,
} from "@/hooks/household-action-online";
import { accountKeys, useAccounts } from "@/hooks/useAccounts";
import { grzKeys, type GrzTBill } from "@/hooks/useGrzSecurities";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/contexts/SessionContext";
import { generateIdempotencyKey, type Account } from "@/lib/api";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { householdCalendarToday, useHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { householdCalendarDate } from "@shared/household-calendar";
import { bookedTBillTerms, isTBillReceiptDate, matchesTBillReceipt, type TBillReceiptRequest } from "./tbillReceiptEvidence";
import { postTBillReceipt, receiptStore, ReceiptRejected, refreshReceiptReads, type ReceiptAttempt, type ReceiptStore } from "./tbillReceiptOperation";
import { eligibleReceiptAccounts, useReceiptRead } from "./tbillReceiptReads";

const connect = (notify: () => void) => subscribeHouseholdConnectivity(notify);

/** A-36: confirm the bank credit of a T-bill awaiting receipt. */
export function TBillReceiptAction({ tbill }: { tbill: GrzTBill }) {
  const session = useSession();
  const status = session.status, lifetime = session.lifetime?.operation;
  if (status?.state !== "ready" || !lifetime?.active || !["owner", "admin", "member"].includes(status.household.role)) return null;
  return <ReceiptPopover key={`${lifetime.id}:${tbill.id}`} tbill={tbill} lifetime={lifetime} />;
}

function ReceiptPopover({ tbill, lifetime }: { tbill: GrzTBill; lifetime: OperationLifetime }) {
  const store = receiptStore(lifetime, tbill.id);
  const attempt = useSyncExternalStore(store.subscribe, store.read, store.read);
  const [open, setOpen] = useState<object | null>(null);
  const current = useRef(open);
  if (!open && (attempt?.phase === "confirmed" || (!attempt && tbill.status !== "awaiting_receipt"))) return null;
  if (!open && !attempt && !bookedTBillTerms(tbill)) return <span className="text-sm">Receipt amounts unavailable</span>;
  return <Popover open={!!open} onOpenChange={visible => {
    current.current = visible ? {} : null;
    setOpen(current.current);
  }}>
    <PopoverTrigger asChild><Button size="sm" variant="outline">
      {attempt ? "Review receipt" : "Confirm receipt"}
    </Button></PopoverTrigger>
    <PopoverContent className="max-h-[70vh] w-80 overflow-y-auto">
      {open && <TBillReceiptForm tbill={tbill} lifetime={lifetime} store={store} isOpen={() => current.current === open} />}
    </PopoverContent>
  </Popover>;
}

type Draft = { accountId: string; date: string; credit: string | null };
type Dispatch = { sending: ReceiptAttempt; canSend: () => boolean; dispatched: boolean };
type FormProps = { tbill: GrzTBill; lifetime: OperationLifetime; store: ReceiptStore; isOpen: () => boolean };

function TBillReceiptForm({ tbill, lifetime, store, isOpen }: FormProps) {
  const client = useQueryClient();
  const billKey = grzKeys.tbills();
  const accountsKey = accountKeys.list();
  const accounts = useAccounts();
  const { toast } = useToast();
  const online = useSyncExternalStore(connect, isHouseholdActionOnline, isHouseholdActionOnline);
  const today = householdCalendarDate(new Date(), useHouseholdCalendarTimeZone());
  const [draft, setDraft] = useState<Draft>({ accountId: "", date: "", credit: null });
  const [notice, setNotice] = useState("");
  const state = useRef(draft);
  const mounted = useRef(false);
  const initialized = useRef(false);
  const authority = useRef(0);
  const attempt = useSyncExternalStore(store.subscribe, store.read, store.read);

  function update(next: Draft) {
    state.current = next;
    setDraft(next);
  }

  function findBill(rows?: GrzTBill[]) {
    const household = lifetime.expectations?.household;
    return rows?.find(bill => bill?.id === tbill.id &&
      (!household || !("householdId" in bill) || bill.householdId === household));
  }

  const readBills = useReceiptRead(client, billKey, [tbill], read => {
    if (read.withdrawn) authority.current++;
    const row = findBill(read.rows);
    const current = store.read();
    const terms = row && bookedTBillTerms(row);
    if (current?.phase === "sending" && read.rows && terms?.key !== current.termsKey) authority.current++;
    if (read.phase === "ready" && read.fromQuery && row && current?.phase === "uncertain" &&
        matchesTBillReceipt(row, tbill.id, current.body, current.termsKey, lifetime.expectations?.household)) {
      store.set({ ...current, phase: "confirmed" });
    }
    if (!read.rows || !state.current.credit) return;
    if (row?.status !== "awaiting_receipt" || terms?.key !== state.current.credit) {
      update({ ...state.current, credit: null });
    }
  });
  const readAccounts = useReceiptRead<Account>(client, accountsKey, undefined, read => {
    const current = state.current;
    const eligible = eligibleReceiptAccounts(read.rows ?? [], lifetime);
    const pending = store.read();
    if (pending?.phase === "sending" && read.rows && !eligible.some(account => account.id === pending.body.accountId)) {
      authority.current++;
    }
    if (read.withdrawn || (read.rows && current.accountId && !eligible.some(account => account.id === current.accountId))) {
      authority.current++;
      if (current.accountId || current.credit) update({ ...current, accountId: "", credit: null });
    }
  });

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const billRead = readBills();
  const accountRead = readAccounts();
  const currentBill = findBill(billRead.fromQuery ? billRead.rows : [tbill]);
  const terms = bookedTBillTerms(currentBill ?? tbill);
  const termsKey = terms?.key;
  useLayoutEffect(() => {
    if (state.current.credit && termsKey !== state.current.credit) update({ ...state.current, credit: null });
  }, [termsKey]);

  useLayoutEffect(() => {
    if (initialized.current || billRead.phase !== "ready" || accountRead.phase !== "ready" || !currentBill) return;
    initialized.current = true;
    const designated = eligibleReceiptAccounts(accountRead.rows ?? [], lifetime).find(account => account.id === currentBill.accountId);
    if (designated) update({ ...state.current, accountId: designated.id });
  }, [accountRead.phase, accountRead.rows, billRead.phase, currentBill, lifetime]);

  function canSend(body: Pick<TBillReceiptRequest, "accountId" | "date">, key: string, original: boolean) {
    if (!mounted.current || !isOpen() || !isHouseholdActionOnline() ||
        !lifetime.active || lifetime !== captureOperationLifetime()) return false;
    const liveAccounts = readAccounts();
    const liveBills = readBills();
    if (liveAccounts.phase !== "ready" || liveBills.phase !== "ready") return false;
    if (!eligibleReceiptAccounts(liveAccounts.rows ?? [], lifetime).some(account => account.id === body.accountId)) return false;
    const liveBill = findBill(liveBills.rows);
    if (!liveBill || (liveBill.status !== "awaiting_receipt" && !(original && liveBill.status === "matured"))) return false;
    const liveTerms = bookedTBillTerms(liveBill);
    return !!liveTerms && liveTerms.key === key && isTBillReceiptDate(body.date, liveTerms.maturity, householdCalendarToday());
  }

  const save = useHouseholdActionMutation<void, Dispatch>({
    meta: { suppressErrorToast: true },
    mutationFn: (dispatch, admission) => postTBillReceipt(tbill.id, dispatch.sending, lifetime, () => {
      admission.assertBeforeSend();
      if (store.read() !== dispatch.sending || !dispatch.canSend()) throw new Error("The receipt draft changed");
    }, sent => { dispatch.dispatched = sent; }),
  });

  async function send(next: ReceiptAttempt, previous: ReceiptAttempt | null, stillValid: () => boolean) {
    if (store.read() !== previous || !stillValid()) return;
    const sending: ReceiptAttempt = { ...next, phase: "sending" };
    const revision = authority.current;
    const dispatch = { sending, dispatched: false, canSend: () => authority.current === revision && stillValid() };
    setNotice("");
    store.set(sending);
    try {
      await save.mutateAsync(dispatch);
      if (store.read() !== sending || !lifetime.active || lifetime !== captureOperationLifetime()) return;
      store.set({ ...sending, phase: "confirmed" });
      refreshReceiptReads(client, lifetime);
      if (mounted.current && isOpen()) toast({ title: "T-bill receipt recorded" });
    } catch (error) {
      if (store.read() !== sending || !lifetime.active || lifetime !== captureOperationLifetime()) return;
      const rejected = error instanceof ReceiptRejected;
      if (!dispatch.dispatched) {
        store.set(previous);
        if (mounted.current && isOpen()) setNotice("The receipt was not sent. Check the current details before trying again.");
      } else {
        store.set({ ...sending, phase: rejected && previous?.phase !== "uncertain" ? "rejected" : "uncertain" });
        refreshReceiptReads(client, lifetime);
      }
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const selected = state.current;
    if (!terms || selected.credit !== terms.key || !canSend(selected, terms.key, false)) return;
    const body: TBillReceiptRequest = {
      operationId: generateIdempotencyKey(), accountId: selected.accountId, date: selected.date, receiptConfirmed: true,
      receivedAmount: { amount: terms.proceeds, currency: "ZMW" },
    };
    void send({ body, termsKey: terms.key, phase: "sending" }, null,
      () => state.current === selected && canSend(body, terms.key, false));
  }

  function reviewNewTerms(rejected: ReceiptAttempt) {
    if (store.read() !== rejected || rejected.phase !== "rejected") return;
    initialized.current = true;
    update({ ...state.current, accountId: "", credit: null });
    store.set(null);
  }

  const eligible = eligibleReceiptAccounts(accountRead.rows ?? [], lifetime);
  const credited = !!terms && draft.credit === terms.key;
  const contextReady = online && billRead.phase === "ready" && currentBill?.status === "awaiting_receipt";
  const canConfirm = !!terms && contextReady && accountRead.phase === "ready" && credited &&
    eligible.some(account => account.id === draft.accountId) && isTBillReceiptDate(draft.date, terms.maturity, today);
  const canRetry = !!attempt && !!terms && online && accountRead.phase === "ready" && billRead.phase === "ready" &&
    !!currentBill && ["awaiting_receipt", "matured"].includes(currentBill.status) && terms.key === attempt.termsKey &&
    eligible.some(account => account.id === attempt.body.accountId) && isTBillReceiptDate(attempt.body.date, terms.maturity, today);

  if (attempt?.phase === "confirmed") return <p role="status">T-bill receipt recorded.</p>;
  const readNotices = <>
    {!online && <p role="status">Reconnect before confirming a Treasury bill receipt.</p>}
    {billRead.phase !== "ready" && <p aria-live="polite" className="text-sm">Refresh Treasury bills before confirming receipt.</p>}
    {billRead.phase === "failed" && <Button type="button" variant="outline" disabled={!online} onClick={() => {
      void client.refetchQueries({ queryKey: billKey, exact: true });
    }}>Retry Treasury bills</Button>}
    {accountRead.phase === "waiting" && <p aria-live="polite" className="text-sm">Waiting for receiving accounts.</p>}
    {accountRead.phase === "failed" && <div role="alert" className="text-sm">
      <p>Unable to load receiving accounts.</p>
      <Button type="button" variant="outline" disabled={!online} onClick={() => { void accounts.refetch(); }}>Retry accounts</Button>
    </div>}
    {notice && <p role="alert">{notice}</p>}
  </>;
  if (attempt) return <div className="space-y-2 text-left">
    <p>Receipt of ZMW {attempt.body.receivedAmount.amount} on {attempt.body.date}.</p>
    {attempt.phase === "sending" && <p role="status">Confirming receipt…</p>}
    {attempt.phase === "uncertain" && <p role="alert">The receipt could not be verified. Check your records or retry the original receipt with the same details.</p>}
    {attempt.phase === "rejected" && <p role="alert">The receipt was refused. Check the details before trying again.</p>}
    {readNotices}
    <Button type="button" disabled={!canRetry || attempt.phase === "sending"} onClick={() => {
      void send(attempt, attempt, () => canSend(attempt.body, attempt.termsKey, true));
    }}>Retry original receipt</Button>
    {attempt.phase === "rejected" && <Button type="button" variant="outline" onClick={() => reviewNewTerms(attempt)}>Review new terms</Button>}
  </div>;

  return <form onSubmit={submit} className="space-y-3 text-left">
    {readNotices}
    {terms ? <>
      <p>Expected bank credit: ZMW {terms.proceeds}, the face value of ZMW {terms.face} less ZMW {terms.withheld} withholding tax.</p>
      <p className="text-sm text-muted-foreground">ZMW {terms.principal} returns as principal; the rest is recorded as interest income.</p>
    </> : <p role="alert">The booked receipt amounts are unavailable. Refresh the Treasury bill before confirming receipt.</p>}
    <p role="note" className="text-sm">This records the bank credit for you. If you import bank statements, skip this credit's line there, or you will count it twice.</p>
    <label className="block">Receiving account<select required className="block w-full rounded-md border bg-background p-2"
      disabled={accountRead.phase !== "ready"} value={draft.accountId}
      onChange={e => update({ ...state.current, accountId: e.target.value, credit: null })}>
      <option value="">Choose a ZMW account</option>{eligible.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
    </select></label>
    {accountRead.phase === "ready" && !eligible.length && <p className="text-sm">No eligible ZMW receiving accounts.</p>}
    <label className="block">Date the bank credited it<Input required type="date" min={terms?.maturity}
      max={today} value={draft.date} onChange={e => update({ ...state.current, date: e.target.value, credit: null })} /></label>
    {terms && <label className="flex items-center gap-2"><input type="checkbox" checked={credited}
      disabled={!contextReady || accountRead.phase !== "ready" || !draft.accountId || !isTBillReceiptDate(draft.date, terms.maturity, today)}
      onChange={e => update({ ...state.current, credit: e.target.checked ? terms.key : null })} />
      The bank credited ZMW {terms.proceeds}</label>}
    <Button type="submit" disabled={!canConfirm}>Confirm receipt</Button>
  </form>;
}
