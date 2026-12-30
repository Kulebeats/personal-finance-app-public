/**
 * FIN-01: a rule made from shared GRZ cash copies the holding's name. Once custody turns
 * private the copy is withheld from a member who cannot see it, and a scheduled posting
 * does not write it onto the shared ledger. The holder, and rules nobody copied, keep theirs.
 */
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { auditLogs, outboxEvents, recurringTransactions, transactions } from "@shared/schema";
import { db } from "../../../db";
import { recurringService } from "../../../services/recurring/RecurringService";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { cleanCoupon, postSharedCoupon, privatizeCustody, secret } from "../../transactions/__tests__/completion-fin01.grz-linked-cash.fixture";

type Viewer = "owner" | "member";
function signed(method: "get" | "post" | "put" | "delete", path: string, viewer: Viewer) {
  const actor = actors.get(viewer)!;
  return request(app)[method](`/api/recurring${path}`).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}
const couponAmount = { amount: "85.00", currency: "ZMW" };
/** The owner makes a rule from the shared coupon and confirms its currency, so it can be processed. */
async function ruleFromCoupon(cashId: string, notes?: string) {
  const { id } = (await signed("post", `/transaction/${cashId}`, "owner").send({ frequency: "monthly", notes }).expect(200)).body.data.recurringRule;
  const { definitionToken } = (await signed("get", `/${id}`, "owner").expect(200)).body.data;
  const confirmed = await signed("put", `/${id}`, "owner")
    .send({ confirmDenomination: true, expectedDefinition: definitionToken, amount: couponAmount }).expect(200);
  expect(confirmed.body.data).toMatchObject({ id, amount: couponAmount, nextDueDate: "2026-03-12" });
  return confirmed.body.data as { id: string; name: string };
}
/** A visible ledger row as the member's detail screen reads it. */
async function memberReads(id: string) {
  const actor = actors.get("member")!;
  return (await request(app).get(`/api/transactions/${id}`).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a).expect(200)).body.data;
}
const postings = (ruleId: string) => db.select({ id: transactions.id, name: transactions.name, notes: transactions.notes, amount: transactions.amount })
  .from(transactions).where(and(eq(transactions.recurringTransactionId, ruleId), eq(transactions.source, "recurring")));

describe("FIN-01 copies of a holding's text follow its custody", () => {
  beforeAll(start, 30_000);
  beforeEach(reset);
  afterEach(async () => {
    try {
      await db.delete(auditLogs).where(and(eq(auditLogs.entityType, "recurring_rule"), inArray(auditLogs.entityId,
        db.select({ id: recurringTransactions.id }).from(recurringTransactions).where(eq(recurringTransactions.householdId, a)))));
      await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
      await db.delete(outboxEvents).where(eq(outboxEvents.householdId, a));
    } finally {
      await cleanCoupon();
    }
  });
  afterAll(stop);

  it.each([[false, "its own name"], [true, "a plain name"]] as const)("posts a due occurrence under private=%s custody with %s", async (isPrivate, _label) => {
    const rule = await ruleFromCoupon(await postSharedCoupon());
    expect(rule.name.toLowerCase()).toContain(secret.toLowerCase());
    if (isPrivate) await privatizeCustody();

    const run = await recurringService.processRecurring(a);

    expect(run).toMatchObject({ errors: [] });
    const booked = await postings(rule.id);
    expect(booked.length).toBeGreaterThan(0);
    for (const row of booked) {
      expect(row.amount).toBe("85.00");
      expect(row.name).toBe(isPrivate ? "Recurring income" : rule.name);
      if (isPrivate) expect(`${row.name} ${row.notes}`).not.toMatch(new RegExp(`${secret}|Gross|WHT`, "i"));
    }
  }, 30_000);

  it("keeps a rule its author wrote and linked to the cash later", async () => {
    const cashId = await postSharedCoupon();
    const written = await signed("post", "", "member").send({ name: "Quarterly interest we expect", type: "income", frequency: "monthly",
      accountId: ids.sharedAccount, amount: { amount: "85.00", currency: "ZMW" }, nextDueDate: "2026-02-12" }).expect(201);
    await signed("post", `/${written.body.data.id}/link`, "member").send({ transactionId: cashId });
    const [linked] = await db.select({ rule: transactions.recurringTransactionId }).from(transactions).where(eq(transactions.id, cashId));
    expect(linked.rule).toBe(written.body.data.id);
    await privatizeCustody();
    const kept = await signed("get", `/${written.body.data.id}`, "member").expect(200);
    expect(kept.body.data.name).toBe("Quarterly interest we expect");
  });

  it("withholds an earlier posting's copied text after its rule is deleted", async () => {
    const rule = await ruleFromCoupon(await postSharedCoupon());
    await recurringService.processRecurring(a);
    const [booked] = await postings(rule.id);
    await signed("delete", `/${rule.id}`, "owner").expect(({ status }) => expect([200, 204]).toContain(status));
    expect((await memberReads(booked.id)).name).toBe(rule.name);
    await privatizeCustody();
    expect(await memberReads(booked.id)).toMatchObject({ name: "Recurring income", notes: null, amount: couponAmount });
  }, 30_000);

  it("withholds an untouched copy after the original cash row's notes change, and a partly edited copy", async () => {
    const cashId = await postSharedCoupon();
    const rule = await ruleFromCoupon(cashId);
    await recurringService.processRecurring(a);
    const [booked] = await postings(rule.id);
    await db.update(transactions).set({ notes: "Reviewed" }).where(eq(transactions.id, cashId));
    await privatizeCustody();
    const withheld = { name: "Recurring income", notes: null };
    expect(await memberReads(booked.id)).toMatchObject(withheld);

    await db.update(transactions).set({ name: `${secret} money`, notes: `From ${secret}` }).where(eq(transactions.id, booked.id));
    expect(await memberReads(booked.id)).toMatchObject(withheld);
  }, 30_000);

  it("keeps the notes the rule's author typed at the start", async () => {
    const rule = await ruleFromCoupon(await postSharedCoupon(), "Set aside every half-year");
    await recurringService.processRecurring(a);
    const [booked] = await postings(rule.id);
    await privatizeCustody();
    expect(await memberReads(booked.id)).toMatchObject({ name: "Recurring income", notes: "[Auto] Set aside every half-year" });
  }, 30_000);

  it("keeps the text a member wrote over an earlier posting", async () => {
    const rule = await ruleFromCoupon(await postSharedCoupon());
    await recurringService.processRecurring(a);
    const [booked] = await postings(rule.id);
    const own = { name: "Half-year income", notes: "For the school fees" };
    await db.update(transactions).set(own).where(eq(transactions.id, booked.id));
    await privatizeCustody();
    expect(await memberReads(booked.id)).toMatchObject(own);
  }, 30_000);

  it("keeps the copied rule readable by the member who holds the custody account", async () => {
    const rule = await ruleFromCoupon(await postSharedCoupon());
    await privatizeCustody();
    await signed("get", `/${rule.id}`, "member").expect(404);
    const held = await signed("get", `/${rule.id}`, "owner").expect(200);
    expect(held.body.data.name).toBe(rule.name);
  });
});
