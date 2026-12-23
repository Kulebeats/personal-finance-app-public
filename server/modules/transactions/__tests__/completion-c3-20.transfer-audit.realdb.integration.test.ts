import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, auditLogs, householdMembers, outboxEvents,
  transactionCreateOwnerIntents, transactions, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { outboxEventService } from "../../../core/events";
import { transactionRepository } from "../../../repositories/TransactionRepository";
import { createSignedHousehold, insertAccount, stepUpSignedHousehold,
  type SignedHousehold } from "../../../__tests__/signed-household-fixture";

type Actor = Pick<SignedHousehold, "app" | "userId" | "householdId" | "headers">;
type Terms = ReturnType<typeof terms>;
type Pair = { outflow: { id: string; transferTransactionId: string }; inflow: { id: string } };
type Shape = "shared" | "private source" | "private destination";

let owner: SignedHousehold | undefined;
let peerUserId: string | undefined;
const actor = () => owner!;
const legsOf = (pair: Pair) => [pair.outflow.id, pair.inflow.id];

async function createPeer(): Promise<Actor> {
  const userId = randomUUID(), email = `c320-peer-${userId}@example.invalid`;
  const password = "SyntheticC320Peer123!";
  const { app, householdId } = actor();
  await db.insert(users).values({ id: userId, email, username: `c320-peer-${userId}`,
    passwordHash: await hashPassword(password), emailVerified: true });
  peerUserId = userId;
  await db.insert(householdMembers).values({ householdId, userId, role: "member" });
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  const peer = { app, householdId, userId, headers: {
    Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
    "X-Capital-Subject": userId, "X-Capital-Household": householdId,
  } };
  await request(app).post("/api/settings/security/step-up").set(peer.headers).send({ password }).expect(200);
  return peer;
}

async function newAccount(source: boolean, isPrivate = false, currency = "USD") {
  const initialBalance = source ? "1000.00" : "0.00";
  return insertAccount(actor(), { isPrivate, currency, initialBalance, balance: initialBalance });
}

function terms(fromAccountId: string, toAccountId: string, amount = "100.00", fxRate?: string) {
  return { fromAccountId, toAccountId, date: "2026-01-10", name: "Synthetic C3-20 transfer",
    notes: "Original transfer evidence", amount: { amount, currency: "USD" }, fxRate };
}

function post(body: Terms, idempotencyKey?: string, by = actor() as Actor) {
  return request(by.app).post("/api/transactions/transfer").set(by.headers).send({ ...body, idempotencyKey });
}

function edit(id: string, body: Terms, by = actor() as Actor) {
  return request(by.app).put(`/api/transactions/transfer/${id}`).set(by.headers).send(body);
}

function remove(id: string, by = actor() as Actor) {
  return request(by.app).delete(`/api/transactions/${id}`).set(by.headers);
}

async function snapshot(reader: Pick<typeof db, "select"> = db, ids: string[] = []) {
  const { householdId, userId } = actor();
  const usersInFixture = peerUserId ? [userId, peerUserId] : [userId];
  return {
    accounts: await reader.select().from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    legs: await reader.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    audits: await reader.select().from(auditLogs).where(and(eq(auditLogs.entityType, "transaction"), or(
      eq(auditLogs.householdId, householdId), inArray(auditLogs.userId, usersInFixture), inArray(auditLogs.entityId, ids),
    ))).orderBy(auditLogs.id),
    receipts: await reader.select().from(transactionCreateOwnerIntents)
      .where(eq(transactionCreateOwnerIntents.householdId, householdId)).orderBy(transactionCreateOwnerIntents.transactionId),
    events: await reader.select({ id: outboxEvents.id, aggregateId: outboxEvents.aggregateId,
      eventType: outboxEvents.eventType, householdId: outboxEvents.householdId, payload: outboxEvents.payload })
      .from(outboxEvents).where(and(eq(outboxEvents.aggregateType, "transaction"), or(
        eq(outboxEvents.householdId, householdId), inArray(outboxEvents.aggregateId, ids),
      ))).orderBy(outboxEvents.id),
  };
}

type State = Awaited<ReturnType<typeof snapshot>>;

function expectPairResponse(data: unknown, pair: Pair, body: Terms) {
  const common = { transferTransactionId: pair.outflow.transferTransactionId,
    name: body.name, date: body.date, notes: body.notes, amount: body.amount };
  expect(data).toMatchObject({
    outflow: { ...common, id: pair.outflow.id, accountId: body.fromAccountId, transferAccountId: body.toAccountId },
    inflow: { ...common, id: pair.inflow.id, accountId: body.toAccountId, transferAccountId: body.fromAccountId },
  });
}

function expectAudit(state: State, action: "CREATE" | "UPDATE" | "DELETE", id: string,
  by: Actor, isPrivate: boolean, details: object) {
  const audits = state.audits.filter(row => row.action === action);
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ entityId: id, userId: by.userId, details });
  // The durable household_id is the audience boundary. Keep the remaining
  // accounting and rollback assertions running even if this oracle fails.
  expect.soft(audits[0].householdId, `${action} audience`).toBe(isPrivate ? null : actor().householdId);
}

function expectBalances(state: State, fromId: string, toId: string, fromBalance: string, toBalance: string) {
  for (const account of state.accounts) {
    const expected = account.id === fromId ? fromBalance : account.id === toId ? toBalance : account.initialBalance;
    expect(account.balance, `balance for ${account.id}`).toBe(expected);
  }
}

function expectPair(state: State, pair: Pair, body: Terms, destinationAmount = body.amount.amount,
  destinationCurrency = "USD", deleted = false) {
  const group = pair.outflow.transferTransactionId;
  expect(state.legs).toHaveLength(2);
  expect(state.legs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: pair.outflow.id, accountId: body.fromAccountId, transferAccountId: body.toAccountId,
      amount: body.amount.amount, currency: "USD", isTransferIn: false, postedBalanceDelta: `-${body.amount.amount}` }),
    expect.objectContaining({ id: pair.inflow.id, accountId: body.toAccountId, transferAccountId: body.fromAccountId,
      amount: destinationAmount, currency: destinationCurrency, isTransferIn: true, postedBalanceDelta: destinationAmount }),
  ]));
  for (const leg of state.legs) {
    expect(leg).toMatchObject({ type: "transfer", transferTransactionId: group, ownerUserId: actor().userId,
      date: body.date, name: body.name, notes: body.notes, postingMode: "posted", postedAccountIsAsset: true });
    expect(leg.deletedAt).toEqual(deleted ? expect.any(Date) : null);
  }
}

function expectReceipt(state: State, pair: Pair, key: string) {
  expect(state.receipts).toMatchObject([{ transactionId: pair.outflow.id, transferInflowId: pair.inflow.id,
    transferGroupId: pair.outflow.transferTransactionId, actorUserId: actor().userId, idempotencyKey: key,
    operation: "transfer", postingConfirmed: true, transferInflowConfirmed: true }]);
}

function effectEvents(state: State, action: string, pair: Pair) {
  const events = state.events.filter(row => row.eventType === `transaction.${action}`);
  expect(events.map(row => row.aggregateId).sort()).toEqual(legsOf(pair).sort());
  expect(new Set(events.map(row => row.id)).size).toBe(2);
  for (const row of events) expect(row).toMatchObject({ householdId: actor().householdId, payload: { id: row.aggregateId } });
  return events;
}

async function failAfterSecondPublish(pair: Pair, action: "updated" | "deleted", mutate: () => request.Test) {
  const ids = legsOf(pair), attempted: string[] = [];
  const publish = outboxEventService.publish.bind(outboxEventService);
  const beforeFault: { state?: State } = {};
  const fault = vi.spyOn(outboxEventService, "publish").mockImplementation(async (event, tx) => {
    const inserted = await publish(event, tx);
    if (event.eventType === `transaction.${action}` && ids.includes(event.aggregateId)) {
      attempted.push(inserted.id);
      if (attempted.length === 2) {
        if (!tx) throw new Error("Expected the real transfer transaction at second event publish");
        beforeFault.state = await snapshot(tx, ids);
        throw new Error("Synthetic failure after both transfer mutation events were inserted");
      }
    }
    return inserted;
  });
  try {
    await mutate().expect(500);
  } finally { fault.mockRestore(); }
  const staged = beforeFault.state;
  if (!staged) throw new Error("The signed mutation did not reach the staged second-event readback");
  expect(effectEvents(staged, action, pair).map(row => row.id).sort()).toEqual(attempted.sort());
  const after = await snapshot(db, ids);
  expect(after.events.filter(row => attempted.includes(row.id))).toEqual([]);
  return { staged, after, attempted };
}

async function expectVisible(by: Actor, id: string, status: number) {
  await request(by.app).get(`/api/transactions/${id}`).set(by.headers).expect(status);
}

describe("C3-20 signed transfer audit audience and atomic accounting", () => {
  beforeEach(async () => {
    owner = await createSignedHousehold("c320-transfer", "USD");
    await stepUpSignedHousehold(owner);
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      // Keep both legs and the protected intent on the same household cascade.
      await owner?.cleanup(async () => {
        const userId = peerUserId;
        if (!userId) return;
        await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
        await pool.query('DELETE FROM "session" WHERE sess->>\'userId\'=$1', [userId]);
        await pool.query("DELETE FROM security_audit_logs WHERE user_id=$1 OR target_user_id=$1", [userId]);
        await db.delete(householdMembers).where(eq(householdMembers.userId, userId));
        await db.delete(users).where(eq(users.id, userId));
      }, true);
    } finally {
      owner = undefined;
      peerUserId = undefined;
    }
  });

  const transitions: [Shape, Shape][] = [
    ["shared", "shared"], ["private source", "private source"], ["private destination", "private destination"],
    ["private source", "shared"], ["private destination", "shared"],
    ["shared", "private source"], ["shared", "private destination"],
  ];
  it.each(transitions)("audits signed CREATE and UPDATE %s → %s with the correct audience", async (beforeShape, afterShape) => {
    const sharedSource = await newAccount(true), privateSource = await newAccount(true, true);
    const sharedDestination = await newAccount(false), privateDestination = await newAccount(false, true);
    const selectTerms = (shape: Shape, amount: string) => terms(
      shape === "private source" ? privateSource : sharedSource,
      shape === "private destination" ? privateDestination : sharedDestination, amount,
    );
    const original = selectTerms(beforeShape, "100.00"), key = randomUUID();
    const changed = { ...selectTerms(afterShape, "125.42"), date: "2026-01-11",
      name: "Updated transfer", notes: "Updated evidence" };
    const pair: Pair = (await post(original, key).expect(201)).body.data;
    const created = await snapshot(db, legsOf(pair));
    expectPair(created, pair, original);
    expectBalances(created, original.fromAccountId, original.toAccountId, "900.00", "100.00");
    expectReceipt(created, pair, key);
    expectAudit(created, "CREATE", pair.outflow.id, actor(), beforeShape !== "shared", {
      isTransfer: true, newValue: { fromAccountId: original.fromAccountId, toAccountId: original.toAccountId,
        amount: "100.00", inflowTransactionId: pair.inflow.id },
    });
    const initialEvents = effectEvents(created, "created", pair);
    for (const event of initialEvents) {
      const accountId = event.aggregateId === pair.outflow.id ? original.fromAccountId : original.toAccountId;
      expect(event.payload).toEqual({ id: event.aggregateId, accountId, type: "transfer", amount: "100.00" });
    }
    const duplicate = await post(original, key).expect(200);
    expect(duplicate.body.isDuplicate).toBe(true);
    expectPairResponse(duplicate.body.data, pair, original);
    expect(await snapshot(db, legsOf(pair))).toEqual(created);

    const privateAudit = beforeShape !== "shared" || afterShape !== "shared";
    const editor = privateAudit ? actor() : await createPeer();
    const mutate = () => edit(pair.inflow.id, changed, editor);
    const baseline = await snapshot(db, legsOf(pair));
    const { staged, after, attempted } = await failAfterSecondPublish(pair, "updated", mutate);
    expect(after).toEqual(baseline);
    const updated = await mutate().expect(200);
    expectPairResponse(updated.body.data, pair, changed);
    const committed = await snapshot(db, legsOf(pair));
    for (const state of [staged, committed]) {
      expectPair(state, pair, changed);
      expectBalances(state, changed.fromAccountId, changed.toAccountId, "874.58", "125.42");
      expect(state.receipts).toEqual(created.receipts);
      expect(state.audits.filter(row => row.action === "CREATE")).toEqual(created.audits);
      expectAudit(state, "UPDATE", pair.inflow.id, editor, privateAudit, {
        transfer: true, oldValue: { fromAccountId: original.fromAccountId, toAccountId: original.toAccountId,
          amount: "100.00", currency: "USD", date: original.date, name: original.name, notes: original.notes },
        newValue: { fromAccountId: changed.fromAccountId, toAccountId: changed.toAccountId, amount: "125.42",
          currency: "USD", date: changed.date, name: changed.name, notes: changed.notes },
      });
      for (const event of effectEvents(state, "updated", pair)) {
        expect(event.payload).toMatchObject({ changes: expect.arrayContaining(["amount", "date", "name", "notes"]) });
      }
      expect(state.events.filter(row => row.eventType === "transaction.created")).toEqual(initialEvents);
    }
    expect(committed.events.filter(row => attempted.includes(row.id))).toEqual([]);
    const replay = await post(original, key).expect(200);
    expect(replay.body.isDuplicate).toBe(true);
    expectPairResponse(replay.body.data, pair, changed);
    expect(await snapshot(db, legsOf(pair))).toEqual(committed);
  }, 30_000);

  it.each(["private source", "private destination"] as const)(
    "rolls back both private DELETE legs, reversals, audit and events after second publish (%s)", async shape => {
      const original = terms(await newAccount(true, shape === "private source"),
        await newAccount(false, shape === "private destination"));
      const key = randomUUID(), pair: Pair = (await post(original, key).expect(201)).body.data;
      const selected = shape === "private source" ? pair.inflow.id : pair.outflow.id;
      const hidden = shape === "private source" ? pair.outflow.id : pair.inflow.id;
      const member = await createPeer();
      await expectVisible(member, hidden, 404);
      await expectVisible(member, selected, 200);
      const before = await snapshot(db, legsOf(pair));
      await remove(hidden, member).expect(404);
      await remove(selected, member).expect(404);
      // A fully shared proposal still cannot authorize mutation of the private old pair.
      const sharedFrom = await newAccount(true), sharedTo = await newAccount(false);
      const unauthorizedBefore = await snapshot(db, legsOf(pair));
      await edit(selected, terms(sharedFrom, sharedTo, "99.00"), member).expect(404);
      expect(await snapshot(db, legsOf(pair))).toEqual(unauthorizedBefore);
      expect(before.legs).toEqual(unauthorizedBefore.legs);
      expect(before.audits).toEqual(unauthorizedBefore.audits);
      expect(before.events).toEqual(unauthorizedBefore.events);

      const mutate = () => remove(selected);
      const { staged, after, attempted } = await failAfterSecondPublish(pair, "deleted", mutate);
      expect(after).toEqual(unauthorizedBefore);
      await mutate().expect(200);
      const committed = await snapshot(db, legsOf(pair));
      for (const state of [staged, committed]) {
        expectPair(state, pair, original, "100.00", "USD", true);
        expectBalances(state, original.fromAccountId, original.toAccountId, "1000.00", "0.00");
        expect(state.receipts).toEqual(before.receipts);
        expect(state.audits.filter(row => row.action === "CREATE")).toEqual(before.audits);
        expectAudit(state, "DELETE", selected, actor(), true, { isTransfer: true, oldValue: {
          amount: "100.00", date: original.date, description: original.name, categoryId: null,
          accountId: selected === pair.inflow.id ? original.toAccountId : original.fromAccountId,
        } });
        for (const event of effectEvents(state, "deleted", pair)) expect(event.payload).toEqual({ id: event.aggregateId });
        expect(state.events.filter(row => row.eventType === "transaction.created")).toEqual(before.events);
      }
      expect(committed.events.filter(row => attempted.includes(row.id))).toEqual([]);
      await mutate().expect(404);
      expect(await snapshot(db, legsOf(pair))).toEqual(committed);
    }, 30_000,
  );

  it("audits the locked selected inflow after a real cross-currency edit between the read and delete locks", async () => {
    const original = terms(await newAccount(true), await newAccount(false, true, "ZMW"), "100.00", "2.5");
    const pair: Pair = (await post(original, randomUUID()).expect(201)).body.data;
    const changed = { ...original, amount: { amount: "125.00", currency: "USD" }, fxRate: "3",
      date: "2026-01-12", name: "Later locked transfer", notes: "Later matching evidence" };
    const readVisible = transactionRepository.findByIdWithVisibility.bind(transactionRepository);
    let observedStale = false;
    const interveningEdit: { state?: State } = {};
    const witness = vi.spyOn(transactionRepository, "findByIdWithVisibility").mockImplementation(async (...args) => {
      const visible = await readVisible(...args);
      if (!observedStale && args[0] === pair.inflow.id && args[2] === actor().userId) {
        expect(visible).toMatchObject({ id: pair.inflow.id, amount: "250.00", name: original.name });
        observedStale = true;
        // Let the real signed pair edit commit before returning the earlier
        // read to the delete service, which has yet to take the pair locks.
        await edit(pair.outflow.id, changed).expect(200);
        interveningEdit.state = await snapshot(db, legsOf(pair));
      }
      return visible;
    });
    try { await remove(pair.inflow.id).expect(200); } finally { witness.mockRestore(); }
    expect(observedStale).toBe(true);
    const afterEdit = interveningEdit.state;
    if (!afterEdit) throw new Error("The intervening signed transfer edit did not commit");
    expectPair(afterEdit, pair, changed, "375.00", "ZMW");
    expectBalances(afterEdit, changed.fromAccountId, changed.toAccountId, "875.00", "375.00");
    const deleted = await snapshot(db, legsOf(pair));
    expectPair(deleted, pair, changed, "375.00", "ZMW", true);
    expectBalances(deleted, changed.fromAccountId, changed.toAccountId, "1000.00", "0.00");
    expectAudit(deleted, "DELETE", pair.inflow.id, actor(), true, { isTransfer: true, oldValue: {
      amount: "375.00", accountId: changed.toAccountId, description: changed.name, date: changed.date, categoryId: null,
    } });
    effectEvents(deleted, "deleted", pair);
    expect(deleted.receipts).toEqual(afterEdit.receipts);
    expect(deleted.audits.filter(row => row.action !== "DELETE")).toEqual(afterEdit.audits);
    await remove(pair.inflow.id).expect(404);
    expect(await snapshot(db, legsOf(pair))).toEqual(deleted);
  }, 30_000);

  it.each([false, true])("preserves ordinary shared-leg metadata PUT audit audience (private destination=%s)", async isPrivate => {
    const original = terms(await newAccount(true), await newAccount(false, isPrivate));
    const key = randomUUID(), pair: Pair = (await post(original, key).expect(201)).body.data;
    const before = await snapshot(db, legsOf(pair)), notes = "Ordinary shared-leg metadata edit";
    await request(actor().app).put(`/api/transactions/${pair.outflow.id}`).set(actor().headers).send({ notes }).expect(200);
    const after = await snapshot(db, legsOf(pair));
    expect(after.accounts).toEqual(before.accounts);
    expect(after.receipts).toEqual(before.receipts);
    expect(after.legs.find(row => row.id === pair.outflow.id)).toMatchObject({ notes, amount: "100.00" });
    expect(after.legs.find(row => row.id === pair.inflow.id)).toMatchObject({ notes: original.notes, amount: "100.00" });
    expectAudit(after, "UPDATE", pair.outflow.id, actor(), isPrivate, { changes: {
      notes: { before: original.notes, after: notes },
    } });
  }, 30_000);

  it("refuses unilateral transfer privacy changes and keeps a shared-leg edit actor-only when its mate is private", async () => {
    const original = terms(await newAccount(true), await newAccount(false));
    const key = randomUUID(), pair: Pair = (await post(original, key).expect(201)).body.data;
    const ids = legsOf(pair), selectedId = pair.outflow.id, mateId = pair.inflow.id;
    const putLeg = (by: Actor, id: string, body: { isPrivate?: boolean; notes?: string }) =>
      request(by.app).put(`/api/transactions/${id}`).set(by.headers).send(body);
    const expectRefusedPrivacyChange = async (isPrivate: boolean) => {
      const response = await putLeg(actor(), mateId, { isPrivate }).expect(400);
      expect(response.body.error.message).toBe("Transfer privacy requires its paired workflow");
    };

    const shared = await snapshot(db, ids);
    await expectRefusedPrivacyChange(true);
    expect(await snapshot(db, ids)).toEqual(shared);

    // Model a retained private leg on shared accounts. Neither transfer HTTP
    // mutation accepts a unilateral privacy toggle.
    await db.update(transactions).set({ isPrivate: true }).where(eq(transactions.id, mateId));
    const member = await createPeer();
    await expectVisible(member, selectedId, 200);
    await expectVisible(member, mateId, 404);
    await expectVisible(actor(), mateId, 200);
    const privateMate = await snapshot(db, ids);
    expect(privateMate.accounts.every(row => row.isPrivate === false)).toBe(true);
    expect(privateMate.legs.find(row => row.id === selectedId)?.isPrivate).toBe(false);
    expect(privateMate.legs.find(row => row.id === mateId)?.isPrivate).toBe(true);
    await expectRefusedPrivacyChange(false);
    await edit(selectedId, original, member).expect(404);
    await remove(selectedId, member).expect(404);
    expect(await snapshot(db, ids)).toEqual(privateMate);

    const notes = "Signed peer metadata on the shared leg";
    const updated = await putLeg(member, selectedId, { notes }).expect(200);
    expect(updated.body.data).toMatchObject({ id: selectedId, isPrivate: false, notes, amount: original.amount });
    const committed = await snapshot(db, ids);
    expect(committed.accounts).toEqual(privateMate.accounts);
    expect(committed.receipts).toEqual(privateMate.receipts);
    expect(committed.legs.find(row => row.id === mateId)).toMatchObject({ isPrivate: true, notes: original.notes });
    expect(committed.legs.find(row => row.id === selectedId)).toMatchObject({ isPrivate: false, notes });
    expectAudit(committed, "UPDATE", selectedId, member, true, { changes: {
      notes: { before: original.notes, after: notes },
    } });
    const event = committed.events.filter(row => row.eventType === "transaction.updated");
    expect(event).toMatchObject([{ aggregateId: selectedId, householdId: actor().householdId,
      payload: { id: selectedId, changes: ["notes"] } }]);
    await expectVisible(member, mateId, 404);

    await remove(selectedId).expect(200);
    const deleted = await snapshot(db, ids);
    expect(deleted.legs).toHaveLength(2);
    expect(deleted.legs.every(row => row.deletedAt instanceof Date)).toBe(true);
    expectBalances(deleted, original.fromAccountId, original.toAccountId, "1000.00", "0.00");
    expect(deleted.receipts).toEqual(committed.receipts);
    expectAudit(deleted, "DELETE", selectedId, actor(), true, { isTransfer: true, oldValue: {
      amount: "100.00", accountId: original.fromAccountId, description: original.name, categoryId: null, date: original.date,
    } });
    effectEvents(deleted, "deleted", pair);
  }, 30_000);

  it.each([false, true])("rejects an audit-only synthetic legacy replay marker (actor-only=%s)", async actorOnly => {
    // Build a real unkeyed, posted pair. Model an older writer by assigning a
    // key without creating original-intent evidence or changing its timestamps.
    const original = terms(await newAccount(true), await newAccount(false, actorOnly));
    const pair: Pair = (await post(original).expect(201)).body.data;
    const key = randomUUID(), ids = legsOf(pair);
    await db.update(transactions).set({ idempotencyKey: key }).where(eq(transactions.id, pair.outflow.id));
    await db.update(transactions).set({ updatedAt: sql`${transactions.createdAt}` }).where(inArray(transactions.id, ids));
    const legacy = await snapshot(db, ids);
    expect(legacy.receipts).toEqual([]);
    expect(legacy.legs.every(row => row.updatedAt.getTime() === row.createdAt.getTime())).toBe(true);
    expectPair(legacy, pair, original);
    expect(legacy.audits.filter(row => row.action === "UPDATE")).toEqual([]);
    const replay = await post(original, key).expect(200);
    expect(replay.body.isDuplicate).toBe(true);
    expectPairResponse(replay.body.data, pair, original);
    expect(await snapshot(db, ids)).toEqual(legacy);

    // Explicit synthetic legacy witness: only an UPDATE marker on the other
    // leg survives, while both timestamp comparisons remain equal.
    await db.insert(auditLogs).values({ userId: actor().userId, householdId: actorOnly ? null : actor().householdId,
      entityType: "transaction", entityId: pair.inflow.id, action: "UPDATE",
      details: { transfer: true, oldValue: { amount: "90.00" }, newValue: { amount: "100.00" } } });
    const marked = await snapshot(db, ids);
    expect(marked.legs).toEqual(legacy.legs);
    expect(marked.receipts).toEqual([]);
    expectAudit(marked, "UPDATE", pair.inflow.id, actor(), actorOnly, { transfer: true });
    await post(original, key).expect(409);
    expect(await snapshot(db, ids)).toEqual(marked);
  }, 30_000);
});
