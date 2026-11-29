import { ORDINARY_CREATE_PREWRITE_VALIDATION } from "@shared/ordinary-transaction-create";
import type { ApiError, CreateTransactionInput } from "./api";
import {
  assertOperationLifetime, captureOperationLifetime, StaleOperationError, subscribeOperationLifetimeRetirement,
  type OperationLifetime,
} from "./operation-lifetime";

type DraftTarget = "form" | { kind: "duplicate"; sourceId: string };
type DraftKind = "form" | "duplicate";
const draftKind = (target: DraftTarget): DraftKind => typeof target === "string" ? target : target.kind;

interface PendingDraft {
  fingerprint: string;
  request: DraftRequest;
  sourceId?: string;
  form: unknown;
  followups: Array<OrdinaryDraftFollowup & { complete: boolean }>;
  followupsUnavailable: boolean;
  mayHaveWritten: boolean;
}
type DraftRequest = Readonly<CreateTransactionInput & { idempotencyKey: string }>;
export interface OrdinaryDraftFollowup { run: (transactionId: string) => Promise<unknown> }
export interface PreparedOrdinaryDraft {
  lifetime: OperationLifetime;
  kind: DraftKind;
  request: DraftRequest;
  followupsUnavailable: boolean;
}
const draftsByKind = {
  form: new WeakMap<OperationLifetime, PendingDraft>(),
  duplicate: new WeakMap<OperationLifetime, PendingDraft>(),
};
const submissionClaims = new WeakMap<OperationLifetime, symbol>();
export class OrdinaryDraftBusyError extends Error { constructor() { super("This transaction submission is already in progress."); } }
// Across reauthorization retain only an operation UUID and a SHA-256 digest.
// Financial input lives solely in the active verified lifetime's weak record.
const identities = new Map<string, Map<string, string>>();
subscribeOperationLifetimeRetirement(lifetime => {
  draftsByKind.form.delete(lifetime);
  draftsByKind.duplicate.delete(lifetime);
  submissionClaims.delete(lifetime);
});

function scope(lifetime: OperationLifetime | null): string {
  assertOperationLifetime(lifetime);
  if (!lifetime?.active || lifetime !== captureOperationLifetime() || !lifetime.expectations?.subject || !lifetime.expectations.household) throw new StaleOperationError();
  return JSON.stringify([lifetime.expectations.subject, lifetime.expectations.household]);
}
function usable(lifetime: OperationLifetime | null): lifetime is OperationLifetime {
  return !!lifetime?.active && lifetime === captureOperationLifetime() && !!lifetime.expectations?.subject && !!lifetime.expectations.household;
}
const storageKey = (identity: string, kind: DraftKind) => kind === "form"
  ? `capital.ordinary-create.v1:${identity}`
  : `capital.ordinary-duplicate.v1:${identity}`;
function readIdentities(identity: string) {
  const cached = identities.get(identity);
  if (cached) return cached;
  const raw = sessionStorage.getItem(identity);
  if (!raw) return new Map<string, string>();
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some(entry => !Array.isArray(entry) || entry.length !== 2 ||
    typeof entry[0] !== "string" || !/^[a-f0-9]{64}$/.test(entry[0]) || typeof entry[1] !== "string" || !/^[a-f0-9-]{36}$/.test(entry[1]))) {
    throw new Error("The earlier transaction retry identity could not be verified. Start another transaction explicitly to replace it.");
  }
  const known = new Map<string, string>(parsed as Array<[string, string]>);
  identities.set(identity, known); return known;
}
function persistIdentities(identity: string, known: Map<string, string>) {
  if (known.size) sessionStorage.setItem(identity, JSON.stringify(Array.from(known.entries())));
  else sessionStorage.removeItem(identity);
  identities.set(identity, known);
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
async function digest(request: CreateTransactionInput, target: DraftTarget) {
  const { idempotencyKey: _key, ...payload } = request;
  const exact = target === "form" ? payload : { sourceId: target.sourceId, payload };
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(exact))));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function ordinaryDraftState(lifetime: OperationLifetime | null, kind: DraftKind = "form") {
  if (!usable(lifetime)) return { pending: false, canRetryOriginal: false, followupsUnavailable: false };
  try { const pending = readIdentities(storageKey(scope(lifetime), kind)).size > 0, active = draftsByKind[kind].get(lifetime);
    return { pending, canRetryOriginal: !!active, followupsUnavailable: pending && (!active || active.followupsUnavailable) }; }
  catch { return { pending: true, canRetryOriginal: false, followupsUnavailable: true }; }
}
export function ordinaryDraftRequest(lifetime: OperationLifetime | null, target: DraftTarget = "form"): PreparedOrdinaryDraft | undefined {
  if (!usable(lifetime)) return undefined;
  const kind = draftKind(target);
  const pending = draftsByKind[kind].get(lifetime);
  if (!pending || (target !== "form" && target.sourceId !== pending.sourceId)) return undefined;
  return { lifetime, kind, request: pending.request, followupsUnavailable: pending.followupsUnavailable };
}
export function claimOrdinaryDraft(lifetime: OperationLifetime | null) {
  scope(lifetime);
  if (submissionClaims.has(lifetime!)) throw new OrdinaryDraftBusyError();
  const token = Symbol(); submissionClaims.set(lifetime!, token);
  return { lifetime: lifetime!, token };
}
export function releaseOrdinaryDraft(claim: ReturnType<typeof claimOrdinaryDraft>) {
  if (submissionClaims.get(claim.lifetime) === claim.token) submissionClaims.delete(claim.lifetime);
}
export function ordinaryDraftForm<T>(lifetime: OperationLifetime | null): T | undefined {
  if (!usable(lifetime)) return undefined;
  const form = draftsByKind.form.get(lifetime)?.form;
  return form === undefined ? undefined : structuredClone(form) as T;
}

export async function prepareOrdinaryDraft(lifetime: OperationLifetime | null, request: CreateTransactionInput, form: unknown,
  generateKey: () => string, followups: OrdinaryDraftFollowup[] = [], assertCurrent: () => void = () => {},
  target: DraftTarget = "form"): Promise<PreparedOrdinaryDraft> {
  const kind = draftKind(target), identity = storageKey(scope(lifetime), kind), captured = lifetime!;
  const payload = structuredClone(request), fingerprint = await digest(payload, target);
  scope(captured); assertCurrent();
  const activeDrafts = draftsByKind[kind];
  const pending = activeDrafts.get(captured), known = new Map(readIdentities(identity));
  if ((pending && pending.fingerprint !== fingerprint) || (!known.has(fingerprint) && known.size > 0)) {
    throw new Error(target === "form"
      ? "An earlier submission is unresolved. Retry its original details, or start another transaction."
      : "A copy is still unresolved. Open the original transaction and retry with its original details and copy date. If the details changed, check your transactions for the copy.");
  }
  if (pending) return { lifetime: captured, kind, request: pending.request, followupsUnavailable: pending.followupsUnavailable };
  const followupsUnavailable = known.has(fingerprint);
  const key = known.get(fingerprint) ?? generateKey();
  const exact = Object.freeze({ ...payload, amount: Object.freeze({ ...payload.amount }), idempotencyKey: key });
  const originalForm = structuredClone(form);
  known.set(fingerprint, key); persistIdentities(identity, known);
  activeDrafts.set(captured, { fingerprint, request: exact, sourceId: target === "form" ? undefined : target.sourceId,
    form: originalForm, followupsUnavailable, mayHaveWritten: followupsUnavailable,
    followups: followupsUnavailable ? [] : followups.map(step => ({ ...step, complete: false })) });
  return { lifetime: captured, kind, request: exact, followupsUnavailable };
}

function isPrewriteRefusal(error: unknown, key: string): boolean {
  if (!(error instanceof Error)) return false;
  const { status, code, details } = error as ApiError;
  return status === 400 && code === "VALIDATION_ERROR" && !!details && typeof details === "object" &&
    "outcome" in details && details.outcome === ORDINARY_CREATE_PREWRITE_VALIDATION &&
    "idempotencyKey" in details && details.idempotencyKey === key;
}

export async function sendOrdinaryDraft<T>(prepared: PreparedOrdinaryDraft, claim: ReturnType<typeof claimOrdinaryDraft>,
  send: (request: DraftRequest) => Promise<T>, assertCurrent: () => void): Promise<T> {
  const { lifetime, kind, request } = prepared;
  const pending = draftsByKind[kind].get(lifetime);
  const ownsDraft = () => claim.lifetime === lifetime && submissionClaims.get(lifetime) === claim.token &&
    !!pending && draftsByKind[kind].get(lifetime)?.request === request;
  scope(lifetime); assertCurrent();
  if (!pending || !ownsDraft()) throw new StaleOperationError();
  const mayHaveWritten = pending.mayHaveWritten;
  // A restored identity and any earlier dispatch without a definitive refusal
  // carry uncertainty across subsequent requests for this same operation.
  pending.mayHaveWritten = true;
  try {
    return await send(request);
  } catch (error) {
    if (!mayHaveWritten && ownsDraft() && isPrewriteRefusal(error, request.idempotencyKey)) {
      assertCurrent();
      completeOrdinaryDraft(prepared);
    }
    throw error;
  }
}

export async function runOrdinaryDraftFollowups(prepared: PreparedOrdinaryDraft, transactionId: string, assertCurrent: () => void) {
  scope(prepared.lifetime); assertCurrent();
  const pending = draftsByKind[prepared.kind].get(prepared.lifetime);
  if (!pending || pending.request !== prepared.request) throw new StaleOperationError();
  for (const step of pending.followups) {
    scope(prepared.lifetime); assertCurrent();
    if (step.complete) continue;
    await step.run(transactionId);
    scope(prepared.lifetime); step.complete = true; assertCurrent();
  }
}
export function completeOrdinaryDraft(prepared: PreparedOrdinaryDraft) {
  const identity = storageKey(scope(prepared.lifetime), prepared.kind), activeDrafts = draftsByKind[prepared.kind];
  const pending = activeDrafts.get(prepared.lifetime);
  if (!pending || pending.request !== prepared.request) return;
  const known = new Map(readIdentities(identity));
  if (known.get(pending.fingerprint) !== prepared.request.idempotencyKey) throw new StaleOperationError();
  known.delete(pending.fingerprint);
  persistIdentities(identity, known); activeDrafts.delete(prepared.lifetime);
}
export function startAnotherOrdinaryDraft(lifetime: OperationLifetime | null) {
  const identity = storageKey(scope(lifetime), "form");
  if (submissionClaims.has(lifetime!)) throw new OrdinaryDraftBusyError();
  persistIdentities(identity, new Map()); draftsByKind.form.delete(lifetime!);
}
