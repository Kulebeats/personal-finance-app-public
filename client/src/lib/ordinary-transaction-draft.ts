import { ORDINARY_CREATE_PREWRITE_VALIDATION } from "@shared/ordinary-transaction-create";
import type { ApiError, CreateTransactionInput } from "./api";
import {
  assertOperationLifetime, captureOperationLifetime, StaleOperationError, subscribeOperationLifetimeRetirement,
  type OperationLifetime,
} from "./operation-lifetime";

type DraftTarget = "form" | { kind: "duplicate"; sourceDigest: string };

interface PendingDraft {
  fingerprint: string;
  request: DraftRequest;
  form: unknown;
  followups: Array<OrdinaryDraftFollowup & { complete: boolean }>;
  followupsUnavailable: boolean;
  mayHaveWritten: boolean;
}
type DraftRequest = Readonly<CreateTransactionInput & { idempotencyKey: string }>;
export interface OrdinaryDraftFollowup { run: (transactionId: string) => Promise<unknown> }
export interface PreparedOrdinaryDraft {
  lifetime: OperationLifetime;
  storageKey: string;
  request: DraftRequest;
  followupsUnavailable: boolean;
}
const activeDrafts = new WeakMap<OperationLifetime, Map<string, PendingDraft>>();
const submissionClaims = new WeakMap<OperationLifetime, symbol>();
export class OrdinaryDraftBusyError extends Error { constructor() { super("This transaction submission is already in progress."); } }
export class OrdinaryDraftRecoveryError extends Error {}
// Across reauthorization retain only an operation UUID and a SHA-256 digest.
// Financial input lives solely in the active verified lifetime's weak record.
const identities = new Map<string, Map<string, string>>();
const listeners = new Set<() => void>();
let revision = 0;
export function subscribeOrdinaryDraftChanges(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const ordinaryDraftRevision = () => revision;
function notifyDraftChange() {
  ++revision;
  listeners.forEach(listener => listener());
}
subscribeOperationLifetimeRetirement(lifetime => {
  submissionClaims.delete(lifetime);
  if (activeDrafts.delete(lifetime)) notifyDraftChange();
});

function scope(lifetime: OperationLifetime | null): string {
  assertOperationLifetime(lifetime);
  if (!lifetime?.active || lifetime !== captureOperationLifetime() || !lifetime.expectations?.subject || !lifetime.expectations.household) throw new StaleOperationError();
  return JSON.stringify([lifetime.expectations.subject, lifetime.expectations.household]);
}
function usable(lifetime: OperationLifetime | null): lifetime is OperationLifetime {
  return !!lifetime?.active && lifetime === captureOperationLifetime() && !!lifetime.expectations?.subject && !!lifetime.expectations.household;
}
const storageKey = (identity: string, target: DraftTarget) => target === "form"
  ? `capital.ordinary-create.v1:${identity}`
  : `capital.ordinary-duplicate.v1:${target.sourceDigest}`;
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
async function sha256(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}
function digest(request: CreateTransactionInput) {
  const { idempotencyKey: _key, ...payload } = request;
  return sha256(JSON.stringify(canonical(payload)));
}
export async function identifyOrdinaryDuplicate(lifetime: OperationLifetime | null, sourceId: string) {
  const identity = scope(lifetime);
  // Keep the source and its verified actor/household scope out of copy keys.
  const sourceDigest = await sha256(JSON.stringify([identity, sourceId]));
  scope(lifetime);
  return { kind: "duplicate", sourceDigest } as const;
}

export function ordinaryDraftState(lifetime: OperationLifetime | null, target: DraftTarget = "form") {
  if (!usable(lifetime)) return { pending: false, canRetryOriginal: false, followupsUnavailable: false };
  try { const slot = storageKey(scope(lifetime), target);
    const pending = readIdentities(slot).size > 0, active = activeDrafts.get(lifetime)?.get(slot);
    return { pending, canRetryOriginal: !!active, followupsUnavailable: pending && (!active || active.followupsUnavailable) }; }
  catch { return { pending: true, canRetryOriginal: false, followupsUnavailable: true }; }
}
export function ordinaryDraftRequest(lifetime: OperationLifetime | null, target: DraftTarget = "form"): PreparedOrdinaryDraft | undefined {
  if (!usable(lifetime)) return undefined;
  const slot = storageKey(scope(lifetime), target);
  const pending = activeDrafts.get(lifetime)?.get(slot);
  return pending && { lifetime, storageKey: slot, request: pending.request, followupsUnavailable: pending.followupsUnavailable };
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
  const form = activeDrafts.get(lifetime)?.get(storageKey(scope(lifetime), "form"))?.form;
  return form === undefined ? undefined : structuredClone(form) as T;
}

export async function prepareOrdinaryDraft(lifetime: OperationLifetime | null, request: CreateTransactionInput, form: unknown,
  generateKey: () => string, followups: OrdinaryDraftFollowup[] = [], assertCurrent: () => void = () => {},
  target: DraftTarget = "form"): Promise<PreparedOrdinaryDraft> {
  const slot = storageKey(scope(lifetime), target), captured = lifetime!;
  const payload = structuredClone(request), fingerprint = await digest(payload);
  scope(captured); assertCurrent();
  const drafts = activeDrafts.get(captured) ?? new Map<string, PendingDraft>();
  const pending = drafts.get(slot), known = new Map(readIdentities(slot));
  if ((pending && pending.fingerprint !== fingerprint) || (!known.has(fingerprint) && known.size > 0)) {
    throw new OrdinaryDraftRecoveryError(target === "form"
      ? "An earlier submission is unresolved. Retry its original details, or start another transaction."
      : "A copy is still unresolved. Retry with the original details and copy date. If the details changed, check your transactions for the copy.");
  }
  if (pending) return { lifetime: captured, storageKey: slot, request: pending.request, followupsUnavailable: pending.followupsUnavailable };
  const followupsUnavailable = known.has(fingerprint);
  const key = known.get(fingerprint) ?? generateKey();
  const exact = Object.freeze({ ...payload, amount: Object.freeze({ ...payload.amount }), idempotencyKey: key });
  const originalForm = structuredClone(form);
  known.set(fingerprint, key); persistIdentities(slot, known);
  drafts.set(slot, { fingerprint, request: exact, form: originalForm, followupsUnavailable, mayHaveWritten: followupsUnavailable,
    followups: followupsUnavailable ? [] : followups.map(step => ({ ...step, complete: false })) });
  activeDrafts.set(captured, drafts);
  notifyDraftChange();
  return { lifetime: captured, storageKey: slot, request: exact, followupsUnavailable };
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
  const { lifetime, storageKey: slot, request } = prepared;
  const pending = activeDrafts.get(lifetime)?.get(slot);
  const ownsDraft = () => claim.lifetime === lifetime && submissionClaims.get(lifetime) === claim.token &&
    !!pending && activeDrafts.get(lifetime)?.get(slot)?.request === request;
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
      // Keep the proof in this lifetime if storage refuses to remove the identity.
      // A subsequent dispatch still starts uncertain until its own response proves no write.
      pending.mayHaveWritten = false;
      // The exact operation can settle after its form or detail view closes.
      completeOrdinaryDraft(prepared);
    }
    throw error;
  }
}

export async function runOrdinaryDraftFollowups(prepared: PreparedOrdinaryDraft, transactionId: string, assertCurrent: () => void) {
  scope(prepared.lifetime); assertCurrent();
  const pending = activeDrafts.get(prepared.lifetime)?.get(prepared.storageKey);
  if (!pending || pending.request !== prepared.request) throw new StaleOperationError();
  for (const step of pending.followups) {
    scope(prepared.lifetime); assertCurrent();
    if (step.complete) continue;
    await step.run(transactionId);
    scope(prepared.lifetime); step.complete = true; assertCurrent();
  }
}
export function completeOrdinaryDraft(prepared: PreparedOrdinaryDraft) {
  scope(prepared.lifetime);
  const drafts = activeDrafts.get(prepared.lifetime), slot = prepared.storageKey;
  const pending = drafts?.get(slot);
  if (!pending || pending.request !== prepared.request) return;
  const known = new Map(readIdentities(slot));
  if (known.get(pending.fingerprint) !== prepared.request.idempotencyKey) throw new StaleOperationError();
  known.delete(pending.fingerprint);
  persistIdentities(slot, known);
  drafts?.delete(slot);
  notifyDraftChange();
}
export function startAnotherOrdinaryDraft(lifetime: OperationLifetime | null) {
  const identity = storageKey(scope(lifetime), "form");
  if (submissionClaims.has(lifetime!)) throw new OrdinaryDraftBusyError();
  persistIdentities(identity, new Map());
  activeDrafts.get(lifetime!)?.delete(identity);
  notifyDraftChange();
}
