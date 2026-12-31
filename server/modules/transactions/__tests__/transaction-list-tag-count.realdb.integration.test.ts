import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tags, transactionSplits, transactionTags, transactions } from "@shared/schema";
import { db } from "../../../db";
import { transactionRepository } from "../../../repositories/TransactionRepository";
import { a, actors, app, b, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

type Actor = "owner" | "member" | "outsider";

function signedHeaders(role: Actor) {
  const { id, cookie } = actors.get(role)!;
  return { Cookie: cookie, "X-Capital-Subject": id, "X-Capital-Household": role === "outsider" ? b : a };
}

const list = (role: Actor, query = {}) => request(app).get("/api/transactions").set(signedHeaders(role)).query(query);
const tagDetail = (role: Actor, id: string) => request(app).get(`/api/tags/transaction/${id}`).set(signedHeaders(role));
const counts = (rows: { id: string; tagCount?: number }[]) => rows.map(({ id, tagCount }) => ({ id, tagCount }));

beforeAll(async () => {
  await start();
  await reset();
}, 30_000);
afterAll(stop);

it("returns just the current household tag count on visible list rows", async () => {
  const zeroId = randomUUID(), privateId = randomUUID(), personalTagId = randomUUID(), archivedTagId = randomUUID();
  const owner = actors.get("owner")!.id;
  const row = { householdId: a, accountId: ids.sharedAccount, ownerUserId: owner, type: "expense" as const,
    amount: "1.00", currency: "ZMW", isPending: false, status: "cleared" as const };
  await db.insert(transactions).values([
    { ...row, id: zeroId, name: "Synthetic untagged row", date: "2026-10-07", isPrivate: false },
    { ...row, id: privateId, name: "Synthetic private row", date: "2026-10-06", isPrivate: true },
  ]);
  const personalName = "Synthetic personal tag", archivedName = "Synthetic archived tag";
  await db.insert(tags).values([
    { id: personalTagId, householdId: a, name: personalName, memberSpecific: true, memberId: owner },
    { id: archivedTagId, householdId: a, name: archivedName },
  ]);
  const splitId = randomUUID();
  await db.update(transactions).set({ currency: "ZMW" }).where(eq(transactions.id, ids.sharedTx));
  await db.insert(transactionSplits).values({ id: splitId, transactionId: ids.sharedTx, amount: "11.11" });

  const before = await list("member").expect(200);
  expect(counts(before.body.data)).toEqual([{ id: zeroId, tagCount: 0 }, { id: ids.sharedTx, tagCount: 1 }]);

  const link = (id: string, tagIds: string[]) => request(app).post(`/api/tags/transaction/${id}`)
    .set(signedHeaders("owner")).send({ tagIds }).expect(200);
  await link(ids.sharedTx, [personalTagId, archivedTagId]);
  await link(privateId, [ids.tag]);
  await request(app).post(`/api/tags/${archivedTagId}/archive`).set(signedHeaders("owner")).expect(200);

  // Legacy data can cross the household boundary through the two independent FKs.
  // Keep the real constraints enabled and exercise the read against that stored link.
  await db.insert(transactionTags).values({ transactionId: ids.sharedTx, tagId: ids.foreignTag });

  const member = await list("member").expect(200);
  expect(counts(member.body.data)).toEqual([{ id: zeroId, tagCount: 0 }, { id: ids.sharedTx, tagCount: 3 }]);
  expect(member.body.pagination).toMatchObject({ total: 2, pageSize: 2, hasNext: false });
  expect(member.body.data[1].splits).toEqual([expect.objectContaining({ id: splitId, amount: { amount: "11.11", currency: "ZMW" } })]);
  for (const record of member.body.data) {
    for (const key of ["tags", "tagIds", "tagNames", "tagDetails"]) expect(record).not.toHaveProperty(key);
  }
  for (const label of [ids.tag, personalTagId, archivedTagId, ids.foreignTag, "A5Tag", personalName, archivedName, "FOREIGN tag"]) {
    expect(member.text).not.toContain(label);
  }

  const linked = await tagDetail("member", ids.sharedTx).expect(200);
  expect(linked.body.data.map(({ id }: { id: string }) => id).sort()).toEqual([ids.tag, personalTagId, archivedTagId].sort());
  expect(member.body.data[1].tagCount).toBe(linked.body.data.length);
  expect((await tagDetail("member", zeroId).expect(200)).body.data).toEqual([]);
  await tagDetail("member", privateId).expect(404);
  await tagDetail("member", ids.privateTx).expect(404);
  await tagDetail("outsider", ids.sharedTx).expect(404);

  const ownerList = await list("owner").expect(200);
  expect(counts(ownerList.body.data).sort((left, right) => left.id.localeCompare(right.id))).toEqual([
    { id: zeroId, tagCount: 0 }, { id: ids.sharedTx, tagCount: 3 }, { id: privateId, tagCount: 1 }, { id: ids.privateTx, tagCount: 1 },
  ].sort((left, right) => left.id.localeCompare(right.id)));
  expect(counts((await list("outsider").expect(200)).body.data)).toEqual([{ id: ids.foreignTx, tagCount: 0 }]);

  const filtered = await list("member", { tags: [ids.tag, personalTagId].join(","), limit: 1 }).expect(200);
  expect(counts(filtered.body.data)).toEqual([{ id: ids.sharedTx, tagCount: 3 }]);
  expect(filtered.body.pagination).toMatchObject({ total: 1, pageSize: 1, hasNext: false });
  const page = await list("member", { limit: 1, offset: 1 }).expect(200);
  expect(counts(page.body.data)).toEqual([{ id: ids.sharedTx, tagCount: 3 }]);
  expect(page.body.pagination).toMatchObject({ total: 2, page: 1, pageSize: 1, hasPrev: true, hasNext: false });

  const detail = await request(app).get(`/api/transactions/${ids.sharedTx}`).set(signedHeaders("member")).expect(200);
  expect(detail.body.data.id).toBe(ids.sharedTx);
  expect(detail.body.data).not.toHaveProperty("tagCount");
  const legacy = await request(app).get("/api/transactions").set("Cookie", actors.get("member")!.cookie).expect(200);
  expect(legacy.body).toEqual(member.body);

  const defaultRows = await transactionRepository.findByHouseholdWithVisibility(a, actors.get("member")!.id);
  expect(defaultRows.map(({ id }) => id)).toEqual([zeroId, ids.sharedTx]);
  for (const record of defaultRows) expect(record).not.toHaveProperty("tagCount");
}, 30_000);
