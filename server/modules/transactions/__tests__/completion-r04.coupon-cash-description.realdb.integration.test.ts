import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grzBondPayments, grzBonds, outboxEvents, rules } from "@shared/schema";
import { db, pool } from "../../../db";
import { grzCouponPaymentKey } from "../../../services/grz/couponPaymentKey";
import { a, b, actors, app, ids, reset, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

const bond = randomUUID(), coupon = randomUUID(), secret = "Synthetic Confidential Custody Holding";
const signed = (test: request.Test, role: Role = "owner") => test.set("Cookie", actors.get(role)!.cookie);
async function clean() {
  await db.delete(rules).where(eq(rules.householdId, a));
  await db.delete(grzBondPayments).where(eq(grzBondPayments.bondId, bond));
  await db.delete(grzBonds).where(eq(grzBonds.id, bond));
  await db.delete(outboxEvents).where(inArray(outboxEvents.householdId, [a, b]));
}
async function post(custody: "private" | "absent" | "public") {
  await db.insert(grzBonds).values({ id: bond, householdId: a,
    accountId: custody === "absent" ? null : custody === "private" ? ids.privateAccount : ids.sharedAccount,
    bondName: secret, tenorYears: 5, faceValue: "1000", purchasePrice: "950", purchaseDate: "2025-01-01", maturityDate: "2030-01-01", couponRate: "0.20" });
  await db.insert(grzBondPayments).values({ id: coupon, bondId: bond, paymentDate: "2026-02-12", paymentType: "coupon",
    grossAmount: "100", withholdingTax: "15", netAmount: "85" });
  const result = await signed(request(app).post(`/api/grz/payments/${coupon}/pay`)).send({ accountId: ids.sharedAccount, date: "2026-02-12" }).expect(200);
  return result.body.data.incomeTransactionId as string;
}
async function peerCash(id: string) {
  const detail = await signed(request(app).get(`/api/transactions/${id}`), "member").expect(200);
  const list = await signed(request(app).get("/api/transactions").query({ accountId: ids.sharedAccount, limit: 100 }), "member").expect(200);
  const listed = list.body.data.find((row: { id: string }) => row.id === id);
  expect(listed).toBeDefined();
  for (const row of [detail.body.data, listed]) {
    expect(row).toMatchObject({ id, accountId: ids.sharedAccount, date: "2026-02-12", type: "income", isPrivate: false,
      amount: { amount: "85.00", currency: "ZMW" } });
  }
  return [detail.body.data, listed] as Array<{ name: string; notes?: string | null; merchantName?: string | null }>;
}
function expectGeneric(rows: Awaited<ReturnType<typeof peerCash>>) {
  for (const row of rows) {
    expect(row.name).toBeTruthy();
    const text = JSON.stringify(row).toLowerCase();
    for (const privateDetail of [secret.toLowerCase(), "gross:", "wht:"]) expect(text).not.toContain(privateDetail);
  }
}

describe("R04 public coupon cash preserves ordinary money without private custody descriptions", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => { await clean(); await reset(); });
  afterAll(async () => { await clean(); await stop(); });

  it.each(["private", "absent"] as const)("gives public cash a generic description for %s custody and retains authorized asset evidence", async custody => {
    const id = await post(custody); expectGeneric(await peerCash(id));
    const owner = await signed(request(app).get("/api/grz/bonds")).expect(200);
    expect(owner.body.data.find((row: { id: string }) => row.id === bond)).toMatchObject({ bondName: secret,
      payments: [expect.objectContaining({ id: coupon, grossAmount: { amount: "100.00", currency: "ZMW" }, withholdingTax: { amount: "15.00", currency: "ZMW" }, netAmount: { amount: "85.00", currency: "ZMW" }, incomeTransactionId: id })] });
    if (custody === "private") {
      const peer = await signed(request(app).get("/api/grz/bonds"), "member").expect(200);
      expect(peer.body.data.some((row: { id: string }) => row.id === bond)).toBe(false);
    }
    expect((await pool.query("select id from transactions where household_id=$1 and idempotency_key=$2", [a, grzCouponPaymentKey(coupon)])).rows).toEqual([{ id }]);
  });
  it("protects already-posted detailed cash through its actual bound coupon without rewriting the original proof", async () => {
    const id = await post("private");
    await pool.query("update transactions set name=$2,notes=$3 where id=$1", [id, `GRZ Coupon: ${secret}`, `Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`]);
    const before = (await pool.query("select * from audit_logs where entity_id=$1 and action='CREATE'", [id])).rows;
    expectGeneric(await peerCash(id));
    expect((await pool.query("select * from audit_logs where entity_id=$1 and action='CREATE'", [id])).rows).toEqual(before);
    expect((await pool.query("select name,notes from transactions where id=$1", [id])).rows[0].notes).toContain(secret);
  });
  it("retains attributable descriptions when the custody is actually shared and visible", async () => {
    const id = await post("public");
    for (const row of await peerCash(id)) expect(row.notes).toContain(`Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`);
  });
  it("dry-runs rules on shared coupon cash without matching or returning a newly private bond name", async () => {
    // Temporarily share the private-account fixture, leaving the cash destination separate.
    const setCustodyPrivate = (isPrivate: boolean) => signed(request(app).put(`/api/accounts/${ids.privateAccount}`))
      .set("X-Capital-Subject", actors.get("owner")!.id).set("X-Capital-Household", a).send({ isPrivate }).expect(200);
    await setCustodyPrivate(false);
    const transactionId = await post("private");
    const asPeer = (call: request.Test) => signed(call, "member")
      .set("X-Capital-Subject", actors.get("member")!.id).set("X-Capital-Household", a);
    async function authorRule(name: string, condition: { type: string; operator: string; value: string }) {
      const created = await asPeer(request(app).post("/api/rules")).send({
        name, conditions: [condition], applyToPast: false,
        actions: [{ type: "rename_merchant", value: "Coupon rule proposal" }],
      }).expect(201);
      return created.body.data.rule.id as string;
    }
    const nameRule = await authorRule("Match bond text", { type: "merchant_name", operator: "contains", value: "Confidential Custody" });
    const amountRule = await authorRule("Match booked coupon", { type: "amount", operator: "equals", value: "85.00" });
    const dryRun = (ruleId: string) => asPeer(request(app).post(`/api/rules/${ruleId}/dry-run`)).send({ transactionId }).expect(200);
    const rows = async (sql: string, id: string) => (await pool.query(sql, [id])).rows;
    const snapshot = async () => ({
      cash: await rows("select * from transactions where id=$1", transactionId),
      destination: await rows("select * from accounts where id=$1", ids.sharedAccount),
      audit: await rows("select * from audit_logs where entity_id=$1 order by id", transactionId),
      ruleRuns: await rows("select * from rule_execution_log where transaction_id=$1 order by id", transactionId),
    });
    const before = await snapshot();
    expect(before.cash).toEqual([expect.objectContaining({ account_id: ids.sharedAccount, name: expect.stringContaining(secret),
      notes: `Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00` })]);
    const shared = await dryRun(nameRule);
    expect.soft(shared.body.data).toMatchObject({ matches: true, proposedUpdates: { name: "Coupon rule proposal" } });
    expect.soft(await snapshot()).toEqual(before);

    await setCustodyPrivate(true);
    const visible = await peerCash(transactionId);
    const hidden = await dryRun(nameRule);
    const planned = await dryRun(amountRule);
    expectGeneric(visible);
    expect.soft(hidden.body.data.matches).toBe(false);
    expect.soft(planned.body.data).toMatchObject({ matches: true, proposedUpdates: { name: "Coupon rule proposal" } });
    // Check details the member did not supply as rule text.
    for (const detail of [secret, "Gross: 100.00", "WHT: 15.00"]) {
      expect.soft(hidden.text).not.toContain(detail);
      expect.soft(planned.text).not.toContain(detail);
    }
    expect(await snapshot()).toEqual(before);
  });
  it("does not reveal a private linked holding through ordinary search or pagination counts", async () => {
    const id = await post("private");
    await pool.query("update transactions set name=$2,original_name=$2,notes=$3 where id=$1", [id, `GRZ Coupon: ${secret}`, `Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`]);
    const result = await signed(request(app).get("/api/transactions").query({ accountId: ids.sharedAccount, search: secret, limit: 100 }), "member").expect(200);
    expect(result.body.data).toEqual([]); expect(result.body.pagination.totalCount).toBe(0);
  });
  it("does not interpret ordinary public notes as a hidden bond linkage", async () => {
    const name = `GRZ Coupon: ${secret}`, notes = `Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`;
    const created = await signed(request(app).post("/api/transactions")).send({ accountId: ids.sharedAccount, date: "2026-02-12", type: "income",
      amount: { amount: "85.00", currency: "ZMW" }, name, notes, isPrivate: false, ownerUserId: null, idempotencyKey: randomUUID() }).expect(201);
    for (const row of await peerCash(created.body.data.id)) expect(row.notes).toBe(notes);
  });
  it.each(["ordinary PUT", "review", "owner", "bulk owner"] as const)("keeps rich legacy receipt details out of the actual %s acknowledgement", async operation => {
    const id = await post("private");
    await pool.query("update transactions set name=$2,original_name=$2,notes=$3 where id=$1", [id, `GRZ Coupon: ${secret}`, `Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`]);
    const original = (await pool.query("select * from audit_logs where entity_id=$1 and action='CREATE'", [id])).rows;
    const before = (await pool.query("select balance from accounts where id=$1", [ids.sharedAccount])).rows;
    const path = operation === "bulk owner" ? "/api/transactions/bulk-owner" : `/api/transactions/${id}${operation === "review" ? "/review" : operation === "owner" ? "/owner" : ""}`;
    const body = operation === "ordinary PUT" ? { isPending: false } : operation === "review" ? { reviewed: true }
      : { ownerUserId: actors.get("member")!.id, ...(operation === "bulk owner" ? { transactionIds: [id] } : {}) };
    const result = await signed(request(app).put(path), "member").send(body).expect(200);
    const rows = Array.isArray(result.body.data) ? result.body.data : [result.body.data]; expectGeneric(rows);
    expect(rows).toEqual([expect.objectContaining({ id, amount: { amount: "85.00", currency: "ZMW" }, accountId: ids.sharedAccount })]);
    expect((await pool.query("select balance from accounts where id=$1", [ids.sharedAccount])).rows).toEqual(before);
    expect((await pool.query("select * from audit_logs where entity_id=$1 and action='CREATE'", [id])).rows).toEqual(original);
  });
  it.each(["private at booking", "private after booking"] as const)("keeps raw descriptor-change and DELETE evidence actor scoped with custody %s", async scope => {
    if (scope === "private after booking") await signed(request(app).put(`/api/accounts/${ids.privateAccount}`)).send({ isPrivate: false }).expect(200);
    const id = await post("private");
    if (scope === "private after booking") await signed(request(app).put(`/api/accounts/${ids.privateAccount}`)).send({ isPrivate: true }).expect(200);
    await pool.query("update transactions set name=$2,notes=$3 where id=$1", [id, `GRZ Coupon: ${secret}`, `Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`]);
    const original = (await pool.query("select * from audit_logs where entity_id=$1 and action='CREATE'", [id])).rows;
    await signed(request(app).put(`/api/transactions/${id}`), "member").send({ notes: "Public cash annotation" }).expect(200);
    await signed(request(app).delete(`/api/transactions/${id}`), "member").expect(200);
    const evidence = (await pool.query("select action,household_id,user_id,details from audit_logs where entity_id=$1 and action in ('UPDATE','DELETE') order by action", [id])).rows;
    expect(evidence).toEqual(["DELETE", "UPDATE"].map(action => expect.objectContaining({ action, household_id: null, user_id: actors.get("member")!.id })));
    expect(JSON.stringify(evidence)).toContain(secret);
    expect((await pool.query("select * from audit_logs where entity_id=$1 and action='CREATE'", [id])).rows).toEqual(original);
  });
  it("keeps detailed currently shared coupon cash in the legitimate review acknowledgement", async () => {
    const id = await post("public");
    const response = await signed(request(app).put(`/api/transactions/${id}/review`), "member").send({ reviewed: true }).expect(200);
    expect(response.body.data.notes).toContain(`Coupon Payment for ${secret}. Gross: 100.00, WHT: 15.00`);
    expect(response.body.data.amount).toEqual({ amount: "85.00", currency: "ZMW" });
  });
});
