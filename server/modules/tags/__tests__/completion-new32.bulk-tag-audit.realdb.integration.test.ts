import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, inArray } from "drizzle-orm";
import { auditLogs, tags } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, reset, snapshot, start, stop } from "./completion-r04.tags.fixture";

const missing = randomUUID();
const targets = [ids.sharedTx, ids.privateTx, ids.foreignTx, missing];

function signed(call: request.Test) {
  const owner = actors.get("owner")!;
  return call.set({ Cookie: owner.cookie, "X-Capital-Subject": owner.id, "X-Capital-Household": a });
}

async function newTag() {
  const id = randomUUID();
  await db.insert(tags).values({ id, householdId: a, name: `Bulk ${id}`, usageCount: 0 });
  return id;
}

function bulk(transactionIds: string[], tagIds: string[]) {
  return signed(request(app).put("/api/transactions/bulk-tags")).send({
    transactionIds, tagIds, batchSize: 901,
    metadata: { batchSize: 902, transactionIds: [ids.foreignTx, missing] },
  }).expect(200);
}

async function state() {
  return { ...await snapshot(), targetAudits: await db.select().from(auditLogs)
    .where(inArray(auditLogs.entityId, targets)).orderBy(asc(auditLogs.id)) };
}

type State = Awaited<ReturnType<typeof state>>;

function expectedAudit(entityId: string, householdId: string | null, addedTagIds: string[], batchSize?: number) {
  return {
    entityType: "transaction", entityId, householdId, userId: actors.get("owner")!.id, action: "LINK",
    details: { operation: "add_tags", addedTagIds, removedTagIds: [], ...(batchSize === undefined ? {} : { batchSize }) },
  };
}

function expectAuditDelta(before: State, after: State, expected: ReturnType<typeof expectedAudit>[]) {
  const old = new Set(before.audit.map(row => row.id));
  const fresh = after.audit.filter(row => !old.has(row.id));
  expect(after.audit.filter(row => old.has(row.id))).toEqual(before.audit);
  expect(after.targetAudits.filter(row => !before.targetAudits.some(previous => previous.id === row.id))).toEqual(fresh);
  expect(fresh).toHaveLength(expected.length);
  expect(fresh.map(({ entityType, entityId, householdId, userId, action, details }) =>
    ({ entityType, entityId, householdId, userId, action, details }))).toEqual(expect.arrayContaining(expected));
}

function expectOnlyLinks(before: State, after: State, tagId: string, transactionIds: string[]) {
  expect(after.links.filter(row => row.transaction_tags.tagId !== tagId)).toEqual(before.links);
  expect(after.links.filter(row => row.transaction_tags.tagId === tagId)
    .map(row => row.transaction_tags.transactionId).sort()).toEqual([...transactionIds].sort());
  expect(after.tags.find(row => row.id === tagId)?.usageCount).toBe(transactionIds.length);
  expect(after.tags.filter(row => row.id !== tagId)).toEqual(before.tags.filter(row => row.id !== tagId));
  expect(after.accounts).toEqual(before.accounts);
}

describe("NEW-32 signed bulk tag audit context", () => {
  beforeAll(start, 30_000);
  beforeEach(reset);
  afterEach(async () => {
    // Also clean a target row if a regression attributed it outside the signed actor's audit scope.
    await db.delete(auditLogs).where(inArray(auditLogs.entityId, targets));
  });
  afterAll(stop);

  it("records the whole requested batch size on each successful item, including its empty-delta retry", async () => {
    const tag = await newTag();
    const singleTag = await newTag();
    const before = await state();
    const transactionIds = [ids.sharedTx, ids.foreignTx, ids.privateTx, missing];
    const tagIds = [ids.tag, tag, tag];
    const result = { totalCount: 4, successCount: 2, results: transactionIds.map(id => ({
      id, success: id === ids.sharedTx || id === ids.privateTx,
    })) };

    expect((await bulk(transactionIds, tagIds)).body.data).toEqual(result);
    const first = await state();
    expectOnlyLinks(before, first, tag, [ids.sharedTx, ids.privateTx]);
    expectAuditDelta(before, first, [expectedAudit(ids.sharedTx, a, [tag], 4), expectedAudit(ids.privateTx, null, [tag], 4)]);

    expect((await bulk(transactionIds, tagIds)).body.data).toEqual(result);
    const retry = await state();
    expect(retry.links).toEqual(first.links);
    expect(retry.tags).toEqual(first.tags);
    expect(retry.accounts).toEqual(first.accounts);
    expectAuditDelta(first, retry, [expectedAudit(ids.sharedTx, a, [], 4), expectedAudit(ids.privateTx, null, [], 4)]);

    await signed(request(app).post(`/api/tags/transaction/${ids.sharedTx}`)).send({ tagIds: [singleTag] }).expect(200);
    const single = await state();
    expectOnlyLinks(retry, single, singleTag, [ids.sharedTx]);
    expectAuditDelta(retry, single, [expectedAudit(ids.sharedTx, a, [singleTag])]);
  });

  it("rolls back just the item whose audit insert fails and counts a later one-item retry separately", async () => {
    const tag = await newTag();
    const before = await state();
    const hook = `new32_bulk_tag_${randomUUID().replaceAll("-", "")}`;
    const witness = `${hook}_seen`;
    try {
      await pool.query(`CREATE SEQUENCE public.${witness}`);
      await pool.query(`CREATE FUNCTION public.${hook}() RETURNS trigger LANGUAGE plpgsql AS $fault$
        BEGIN IF NEW.entity_type = 'transaction' AND NEW.entity_id = '${ids.privateTx}'::uuid
          AND NEW.action = 'LINK' AND NEW.user_id = '${actors.get("owner")!.id}'::uuid THEN
          PERFORM nextval('public.${witness}');
          RAISE EXCEPTION 'Synthetic bulk tag audit refusal' USING ERRCODE = '23514';
        END IF; RETURN NEW; END; $fault$`);
      await pool.query(`CREATE TRIGGER ${hook} AFTER INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION public.${hook}()`);
      expect((await bulk([ids.privateTx, ids.sharedTx], [tag])).body.data).toEqual({
        totalCount: 2, successCount: 1, results: [{ id: ids.privateTx, success: false }, { id: ids.sharedTx, success: true }],
      });
      expect((await pool.query(`SELECT last_value::text, is_called FROM public.${witness}`)).rows)
        .toEqual([{ last_value: "1", is_called: true }]);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${hook} ON audit_logs`);
      await pool.query(`DROP FUNCTION IF EXISTS public.${hook}()`);
      await pool.query(`DROP SEQUENCE IF EXISTS public.${witness}`);
    }

    const mixed = await state();
    expectOnlyLinks(before, mixed, tag, [ids.sharedTx]);
    expectAuditDelta(before, mixed, [expectedAudit(ids.sharedTx, a, [tag], 2)]);

    expect((await bulk([ids.privateTx], [tag])).body.data).toEqual({
      totalCount: 1, successCount: 1, results: [{ id: ids.privateTx, success: true }],
    });
    const retried = await state();
    expectOnlyLinks(before, retried, tag, [ids.sharedTx, ids.privateTx]);
    expectAuditDelta(mixed, retried, [expectedAudit(ids.privateTx, null, [tag], 1)]);
  });
});
