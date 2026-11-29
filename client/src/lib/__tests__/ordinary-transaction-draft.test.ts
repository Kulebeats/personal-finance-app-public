import { webcrypto } from "node:crypto";
import { ORDINARY_CREATE_PREWRITE_VALIDATION } from "@shared/ordinary-transaction-create";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CreateTransactionInput } from "../api";
import * as lifetime from "../operation-lifetime";
import * as drafts from "../ordinary-transaction-draft";

const identity = { subject: "subject-a", household: "household-a" };
const input: CreateTransactionInput = { accountId: "cash", date: "2026-02-12", name: "Confidential orchard",
  amount: { amount: "25.00", currency: "ZMW" }, type: "expense", isPrivate: true, ownerUserId: identity.subject };
const key = () => crypto.randomUUID();
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { get length() { return values.size; }, key: (index: number) => Array.from(values.keys())[index] ?? null,
    getItem: (name: string) => values.get(name) ?? null, setItem: (name: string, value: string) => { values.set(name, value); },
    removeItem: (name: string) => { values.delete(name); }, clear: () => values.clear() });
  lifetime.activateOperationLifetime(lifetime.createOperationLifetime(identity));
});
afterEach(() => { lifetime.retireOperationLifetime(); vi.unstubAllGlobals(); });

it("retires the cached form and exact payload immediately, retaining only a key/hash across a same-tab module reload", async () => {
  const operation = lifetime.captureOperationLifetime();
  const original = await drafts.prepareOrdinaryDraft(operation, input, { note: "Private form input" }, key);
  expect(Object.isFrozen(original.request)).toBe(true); expect(Object.isFrozen(original.request.amount)).toBe(true);
  lifetime.retireOperationLifetime(); expect(drafts.ordinaryDraftForm(operation)).toBeUndefined();
  const stored = Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.getItem(sessionStorage.key(index)!)).join("");
  expect(stored).toContain(original.request.idempotencyKey); for (const secret of ["Confidential", "25.00", "ZMW", "Private form input"]) expect(stored).not.toContain(secret);
  vi.resetModules();
  const reloadedLifetime = await import("../operation-lifetime"), reloadedDrafts = await import("../ordinary-transaction-draft");
  const next = reloadedLifetime.createOperationLifetime(identity); reloadedLifetime.activateOperationLifetime(next);
  try {
    expect(reloadedDrafts.ordinaryDraftForm(next)).toBeUndefined();
    const replay = await reloadedDrafts.prepareOrdinaryDraft(next, input, { reentered: true }, key);
    expect(replay.request).toEqual(original.request);
    reloadedDrafts.completeOrdinaryDraft(replay);
  } finally { reloadedLifetime.retireOperationLifetime(); }
});
it("does not clear a safe retry identity when completion storage fails after a committed response", async () => {
  const operation = lifetime.captureOperationLifetime(), original = await drafts.prepareOrdinaryDraft(operation, input, {}, key);
  const failure = vi.spyOn(sessionStorage, "removeItem").mockImplementationOnce(() => { throw new Error("Synthetic unavailable storage"); });
  expect(() => drafts.completeOrdinaryDraft(original)).toThrow("Synthetic unavailable storage"); failure.mockRestore();
  const replay = await drafts.prepareOrdinaryDraft(operation, input, {}, key); expect(replay.request).toEqual(original.request);
  drafts.completeOrdinaryDraft(replay);
});
it("blocks a retired preparation before it can register or dispatch a replacement operation", async () => {
  const operation = lifetime.captureOperationLifetime(); lifetime.retireOperationLifetime();
  await expect(drafts.prepareOrdinaryDraft(operation, input, {}, key)).rejects.toThrow(/session changed/i);
  expect(sessionStorage.length).toBe(0);
});

it.each(["form", "duplicate"] as const)("treats a %s key restored after a full same-tab module reload as uncertain", async kind => {
  const operation = lifetime.captureOperationLifetime();
  const target = kind === "form" ? "form" : await drafts.identifyOrdinaryDuplicate(operation, "original-source");
  const original = await drafts.prepareOrdinaryDraft(operation, input, undefined, key, [], undefined, target);
  const firstClaim = drafts.claimOrdinaryDraft(operation);
  await expect(drafts.sendOrdinaryDraft(original, firstClaim, async () => { throw new TypeError("Lost reply"); }, () => {})).rejects.toThrow("Lost reply");
  drafts.releaseOrdinaryDraft(firstClaim);
  lifetime.retireOperationLifetime();
  vi.resetModules();

  const freshLifetime = await import("../operation-lifetime"), freshDrafts = await import("../ordinary-transaction-draft");
  const next = freshLifetime.createOperationLifetime(identity);
  freshLifetime.activateOperationLifetime(next);
  try {
    const nextTarget = kind === "form" ? "form" : await freshDrafts.identifyOrdinaryDuplicate(next, "original-source");
    expect(nextTarget).toEqual(target);
    expect(freshDrafts.ordinaryDraftRequest(next, nextTarget)).toBeUndefined();
    const restored = await freshDrafts.prepareOrdinaryDraft(next, input, undefined, key, [], undefined, nextTarget);
    expect(restored.request).toEqual(original.request);
    const refusal = Object.assign(new Error("Pre-write refusal"), { status: 400, code: "VALIDATION_ERROR",
      details: { outcome: ORDINARY_CREATE_PREWRITE_VALIDATION, idempotencyKey: restored.request.idempotencyKey } });
    const claim = freshDrafts.claimOrdinaryDraft(next);
    await expect(freshDrafts.sendOrdinaryDraft(restored, claim, async () => { throw refusal; }, () => {})).rejects.toBe(refusal);
    freshDrafts.releaseOrdinaryDraft(claim);
    expect(freshDrafts.ordinaryDraftRequest(next, nextTarget)?.request).toEqual(original.request);
    expect(freshDrafts.ordinaryDraftState(next, nextTarget)).toMatchObject({ pending: true, canRetryOriginal: true });
    freshDrafts.completeOrdinaryDraft(restored);
  } finally { freshLifetime.retireOperationLifetime(); }
});

it("keeps the same copy source independent across verified households and retains its earlier key", async () => {
  const operation = lifetime.captureOperationLifetime();
  const first = await drafts.identifyOrdinaryDuplicate(operation, "original-source");
  const original = await drafts.prepareOrdinaryDraft(operation, input, undefined, key, [], undefined, first);
  const otherLifetime = lifetime.createOperationLifetime({ ...identity, household: "household-b" });
  lifetime.activateOperationLifetime(otherLifetime);
  const other = await drafts.identifyOrdinaryDuplicate(otherLifetime, "original-source");
  expect(other.sourceDigest).not.toBe(first.sourceDigest);
  expect(drafts.ordinaryDraftState(otherLifetime, other).pending).toBe(false);
  const next = await drafts.prepareOrdinaryDraft(otherLifetime, input, undefined, key, [], undefined, other);
  expect(next.request.idempotencyKey).not.toBe(original.request.idempotencyKey);
  drafts.completeOrdinaryDraft(next);

  const returning = lifetime.createOperationLifetime(identity);
  lifetime.activateOperationLifetime(returning);
  const originalTarget = await drafts.identifyOrdinaryDuplicate(returning, "original-source");
  const restored = await drafts.prepareOrdinaryDraft(returning, input, undefined, key, [], undefined, originalTarget);
  expect(restored.request).toEqual(original.request);
  drafts.completeOrdinaryDraft(restored);
});
