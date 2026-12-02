import { randomUUID } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANUAL_TRADE_PREWRITE_REFUSAL } from "@shared/manual-investment-trade";
import { accounts, auditLogs, holdings, householdMembers, investmentManualTradeReceipts, investmentTransactions,
  securities, taxLotDisposals, taxLots, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { verifyDatabaseTarget } from "../../../testing/test-target.mjs";

const buy = { type: "buy", quantity: "2", price: "10", amount: "21.00", fees: "1.00", transactionDate: "2026-03-12" };
const sell = { type: "sell", quantity: "2", price: "12", amount: "23.00", fees: "1.00", transactionDate: "2026-03-14" };
let owner: SignedHousehold | undefined;
let accountId: string;
let securityId: string;
let holdingId: string;
let custodyMemberId: string | undefined;

function fixture() {
  if (!owner) throw new Error("Missing signed manual trade fixture");
  return owner;
}

function trade(terms: object) {
  const actor = fixture();
  return request(actor.app).post("/api/investments/transactions").set(actor.headers).send({
    accountId, holdingId, securityId, currency: actor.currency, ...terms,
  });
}

async function state() {
  const { householdId, userId } = fixture();
  const [holding] = await db.select().from(holdings).where(eq(holdings.id, holdingId));
  const [account] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, accountId));
  return {
    holding, account,
    trades: await db.select().from(investmentTransactions).where(eq(investmentTransactions.householdId, householdId))
      .orderBy(investmentTransactions.id),
    lots: await db.select().from(taxLots).where(eq(taxLots.householdId, householdId)).orderBy(taxLots.id),
    disposals: await db.select().from(taxLotDisposals).where(eq(taxLotDisposals.householdId, householdId)).orderBy(taxLotDisposals.id),
    audits: await db.select().from(auditLogs).where(and(
      or(eq(auditLogs.householdId, householdId), eq(auditLogs.userId, userId)),
      eq(auditLogs.entityType, "investment_transaction"),
    )).orderBy(auditLogs.id),
    receipts: await db.select().from(investmentManualTradeReceipts).where(eq(investmentManualTradeReceipts.householdId, householdId))
      .orderBy(investmentManualTradeReceipts.idempotencyKey),
  };
}

function createAudit(entityId: string, terms: object) {
  return expect.objectContaining({ entityId, userId: fixture().userId, action: "CREATE",
    details: expect.objectContaining({ newValue: expect.objectContaining(terms) }) });
}

describe("C3-32 signed manual trade retries", () => {
  beforeEach(async () => {
    await verifyDatabaseTarget();
    securityId = randomUUID();
    holdingId = randomUUID();
    owner = await createSignedHousehold("c332-trade", "ZMW");
    accountId = await insertAccount(owner, { type: "investment" });
    await db.insert(securities).values({ id: securityId, symbol: `R32${securityId.slice(0, 8)}`, name: "Synthetic trade security",
      type: "stock", currency: owner.currency });
    await db.insert(holdings).values({ id: holdingId, householdId: owner.householdId, accountId, securityId, quantity: "0" });
  }, 30_000);

  afterEach(async () => {
    const current = owner;
    const custodyMember = custodyMemberId;
    owner = undefined;
    custodyMemberId = undefined;
    if (!current) return;
    await current.cleanup(undefined, true);
    await db.delete(securities).where(eq(securities.id, securityId));
    if (custodyMember) await db.delete(users).where(eq(users.id, custodyMember));
  });

  it("replays a keyed buy after its first acknowledgment is discarded without duplicating financial effects", async () => {
    const intent = { ...buy, idempotencyKey: randomUUID() };
    await trade(intent).expect(201);
    const created = await state();
    expect(created.trades).toHaveLength(1);
    const [original] = created.trades;
    expect(original).toMatchObject({ type: "buy", holdingId, amount: "21.00", fees: "1.00" });
    expect(created.lots).toEqual([expect.objectContaining({ transactionId: original.id,
      quantity: "2.00000000", remainingQuantity: "2.00000000", costBasis: "21.00" })]);
    expect(created.holding).toMatchObject({ quantity: "2.00000000", costBasis: "21.00" });
    expect(created.disposals).toEqual([]);
    expect(created.audits).toEqual([createAudit(original.id, { type: "buy", amount: "21.00", feesDeclared: true })]);
    expect(created.receipts).toEqual([expect.objectContaining({ actorUserId: fixture().userId, idempotencyKey: intent.idempotencyKey,
      requestVersion: 1, tradeId: original.id, requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      resultDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })]);

    const replay = await trade(intent);
    expect.soft(replay.status).toBe(200);
    expect.soft(replay.body.data).toEqual({ ...original, createdAt: original.createdAt?.toISOString() ?? null });
    expect(await state()).toEqual(created);
  });

  it("serializes two concurrent signed requests for the same keyed buy", async () => {
    const intent = { ...buy, idempotencyKey: randomUUID() };
    const [first, second] = await Promise.all([trade(intent), trade({ ...intent, idempotencyKey: intent.idempotencyKey.toUpperCase() })]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(first.body.data).toEqual(second.body.data);
    const stored = await state();
    expect(stored.trades.map(row => row.id)).toEqual([first.body.data.id]);
    expect(stored.lots).toHaveLength(1);
    expect(stored.audits).toHaveLength(1);
    expect(stored.receipts).toHaveLength(1);
    expect(stored.holding).toMatchObject({ quantity: "2.00000000", costBasis: "21.00" });
  });

  it("commits an ordinary audited account rename alongside a keyed purchase", async () => {
    const actor = fixture();
    const name = "Renamed trade custody";
    const intent = { ...buy, idempotencyKey: randomUUID() };
    const [renamed, created] = await Promise.all([
      request(actor.app).put(`/api/accounts/${accountId}`).set(actor.headers).send({ name }).expect(200),
      trade(intent).expect(201),
    ]);
    expect(renamed.body.data).toMatchObject({ id: accountId, name });
    const [account] = await db.select({ name: accounts.name }).from(accounts).where(eq(accounts.id, accountId));
    expect(account?.name).toBe(name);
    const edits = await db.select().from(auditLogs).where(and(
      eq(auditLogs.entityType, "account"), eq(auditLogs.entityId, accountId), eq(auditLogs.action, "UPDATE"),
    ));
    expect(edits).toEqual([expect.objectContaining({ userId: actor.userId, details: expect.objectContaining({
      newValue: expect.objectContaining({ name }),
    }) })]);
    const stored = await state();
    expect(stored.trades.map(row => row.id)).toEqual([created.body.data.id]);
    expect(stored.lots).toHaveLength(1);
    expect(stored.audits).toHaveLength(1);
    expect(stored.receipts).toHaveLength(1);
  });

  it("returns request-bound validation proof before writing any part of a malformed trade", async () => {
    const idempotencyKey = randomUUID().toUpperCase();
    const before = await state();
    const refusal = await trade({ ...buy, transactionDate: "0000-03-12", idempotencyKey }).expect(400);
    expect(refusal.body.error).toMatchObject({
      code: "VALIDATION_ERROR",
      fields: [expect.objectContaining({ field: "transactionDate" })],
      details: { outcome: MANUAL_TRADE_PREWRITE_REFUSAL, idempotencyKey },
    });
    expect(await state()).toEqual(before);
    await trade({ ...buy, idempotencyKey: randomUUID() }).expect(201);
  });

  it("returns request-bound conflict proof before a fresh sale with insufficient shares", async () => {
    await trade({ ...buy, quantity: "1", amount: "11.00" }).expect(201);
    const intent = { ...sell, idempotencyKey: randomUUID() };
    const before = await state();
    const refusal = await trade(intent).expect(409);
    expect(refusal.body.error).toMatchObject({
      code: "CONFLICT", message: "Insufficient shares to sell",
      details: { outcome: MANUAL_TRADE_PREWRITE_REFUSAL, idempotencyKey: intent.idempotencyKey },
    });
    expect(await state()).toEqual(before);
    const corrected = await trade({ ...sell, quantity: "1", amount: "11.00", idempotencyKey: randomUUID() }).expect(201);
    expect((await state()).disposals).toEqual([expect.objectContaining({ transactionId: corrected.body.data.id })]);
  });

  it("returns the same sale after the booked disposal leaves too few shares for a new sale", async () => {
    const purchase = await trade({ ...buy, quantity: "3", amount: "30.00", fees: "0.00" }).expect(201);
    const intent = { ...sell, idempotencyKey: randomUUID() };
    const original = await trade(intent).expect(201);
    const booked = await state();
    expect(booked.trades).toHaveLength(2);
    expect(booked.holding).toMatchObject({ quantity: "1.00000000", costBasis: "10.00" });
    expect(booked.lots).toEqual([expect.objectContaining({ transactionId: purchase.body.data.id,
      quantity: "3.00000000", remainingQuantity: "1.00000000", costBasis: "30.00" })]);
    expect(booked.disposals).toEqual([expect.objectContaining({ transactionId: original.body.data.id,
      taxLotId: booked.lots[0].id, quantity: "2.00000000", proceeds: "23.00", costBasis: "20.00", realizedGain: "3.00" })]);
    expect(booked.audits).toHaveLength(2);
    expect(booked.audits).toContainEqual(createAudit(original.body.data.id, { type: "sell", amount: "23.00", feesDeclared: true }));

    const replay = await trade(intent);
    expect.soft(replay.status).toBe(200);
    expect.soft(replay.body.data).toEqual(original.body.data);
    expect(await state()).toEqual(booked);
    await trade(sell).expect(409);
    expect(await state()).toEqual(booked);
  });

  it("refuses reuse of a key for different valid trade terms without changing the original result or ledger", async () => {
    const intent = { ...buy, idempotencyKey: randomUUID() };
    const original = await trade(intent).expect(201);
    const created = await state();

    const changed = await trade({ ...intent, price: "11", amount: "23.00" });
    expect.soft(changed.status).toBe(409);
    expect.soft(changed.body.error.details).toBeUndefined();
    expect.soft(await state()).toEqual(created);
    const replay = await trade(intent);
    expect.soft(replay.status).toBe(200);
    expect(replay.body.data).toEqual(original.body.data);
  });

  it.each(["missing", "changed"] as const)("keeps the retry fence when the original trade is %s", async proof => {
    const intent = { ...buy, idempotencyKey: randomUUID() };
    const original = await trade(intent).expect(201);
    const originalId = eq(investmentTransactions.id, original.body.data.id);
    if (proof === "missing") await db.delete(investmentTransactions).where(originalId);
    else await db.update(investmentTransactions).set({ notes: "Synthetic later note change" }).where(originalId);
    const beforeRetry = await state();
    expect(beforeRetry.receipts).toHaveLength(1);

    const refused = await trade(intent).expect(409);
    expect(refused.body.error.details).toBeUndefined();
    expect(await state()).toEqual(beforeRetry);
  });

  it("withholds the receipt result when current custody is unavailable", async () => {
    const intent = { ...buy, idempotencyKey: randomUUID() };
    await trade(intent).expect(201);
    await db.update(accounts).set({ deletedAt: new Date() }).where(eq(accounts.id, accountId));
    const before = await state();
    const refused = await trade(intent).expect(409);
    expect(refused.body).not.toHaveProperty("data");
    expect(refused.body.error.details).toBeUndefined();
    expect(await state()).toEqual(before);
  });

  it("withholds the receipt from a current actor after another member takes the custody private", async () => {
    const actor = fixture();
    const memberId = randomUUID();
    custodyMemberId = memberId;
    await db.insert(users).values({
      id: memberId, email: `c332-custody-${memberId}@example.invalid`, username: `c332-custody-${memberId}`,
      passwordHash: await hashPassword("SyntheticCustodyMember123!"), emailVerified: true,
    });
    await db.insert(householdMembers).values({ householdId: actor.householdId, userId: memberId, role: "member" });
    const intent = { ...buy, idempotencyKey: randomUUID() };
    const posted = await trade(intent).expect(201);
    expect((await trade(intent).expect(200)).body.data.id).toBe(posted.body.data.id);

    const custody = await request(actor.app).put(`/api/accounts/${accountId}`).set(actor.headers)
      .send({ isPrivate: true, ownerUserId: memberId }).expect(200);
    expect(custody.body.data).toMatchObject({ id: accountId, deletedAt: null, isPrivate: true, ownerUserId: memberId });
    const visible = await request(actor.app).get("/api/investments/transactions").set(actor.headers).expect(200);
    expect(visible.body.data).toEqual([]);

    const before = await state();
    expect(before.receipts).toHaveLength(1);
    const refused = await trade(intent).expect(409);
    expect(refused.body.error).toMatchObject({ code: "CONFLICT", message: "The original manual trade receipt is unavailable" });
    expect(refused.body).not.toHaveProperty("data");
    expect(refused.body.error).not.toHaveProperty("details");
    expect(await state()).toEqual(before);
  });

  it.each(["audit", "receipt"] as const)("rolls back a sale and its FIFO changes if the %s insert fails", async failure => {
    await trade(buy).expect(201);
    const intent = { ...sell, idempotencyKey: randomUUID() };
    const before = await state();
    const fault = `c332_trade_fault_${intent.idempotencyKey.replace(/-/g, "")}`;
    const table = failure === "audit" ? "audit_logs" : "investment_manual_trade_receipts";
    // Limit the synthetic failure to the fixture's sale, after the FIFO writes.
    const condition = failure === "audit"
      ? `NEW.user_id = '${fixture().userId}'::uuid AND NEW.entity_type = 'investment_transaction'`
      : `NEW.idempotency_key = '${intent.idempotencyKey}'::uuid`;
    try {
      await pool.query(`CREATE FUNCTION public."${fault}"() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
        BEGIN
          IF ${condition} THEN
            RAISE EXCEPTION 'Synthetic manual trade insert failure';
          END IF;
          RETURN NEW;
        END $body$;
        CREATE TRIGGER "${fault}" BEFORE INSERT ON public.${table}
          FOR EACH ROW EXECUTE FUNCTION public."${fault}"()`);
      const refused = await trade(intent).expect(500);
      expect(refused.body.error.details).toBeUndefined();
      expect(await state()).toEqual(before);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS "${fault}" ON public.${table};
        DROP FUNCTION IF EXISTS public."${fault}"()`);
    }
    const corrected = await trade(intent).expect(201);
    expect((await trade(intent).expect(200)).body.data).toEqual(corrected.body.data);
  });

  it.each(["keyed", "unkeyed"] as const)("records intentionally identical %s purchases as separate trades", async (mode) => {
    const submit = () => trade(mode === "keyed" ? { ...buy, idempotencyKey: randomUUID() } : buy);
    const first = await submit().expect(201);
    const second = await submit().expect(201);
    expect(second.body.data.id).not.toBe(first.body.data.id);
    const created = await state();
    expect(created.trades).toHaveLength(2);
    expect(created.lots.map(lot => lot.transactionId).sort()).toEqual([first.body.data.id, second.body.data.id].sort());
    expect(created.audits).toHaveLength(2);
    expect(created.receipts.map(receipt => receipt.tradeId).sort()).toEqual(mode === "keyed"
      ? [first.body.data.id, second.body.data.id].sort()
      : []);
    expect(created.holding).toMatchObject({ quantity: "4.00000000", costBasis: "42.00" });
    expect(created.disposals).toEqual([]);
  });
});
