import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { categories, categoryGroups, householdMembers, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { resolvedDatedFlowFxRate } from "../../../repositories/fx/resolvedFxRate";
import { analyticsCache } from "../../../services/AnalyticsCache";

const date = "2026-10-27";
const groupId = randomUUID(), otherGroupId = randomUUID();
const target = { id: `a${randomUUID().slice(1)}`, name: "Selected category below the cap", displayOrder: 10 };
const other = { id: randomUUID(), name: "Category in the other group", displayOrder: 0 };
const top = Array.from({ length: 10 }, (_, displayOrder) => ({
  id: randomUUID(), name: `Top category ${displayOrder + 1}`, displayOrder,
}));
const money = (amount: string) => ({ amount, currency: "ZMW" });

describe("FIN-05 signed subcategory ranking", () => {
  let reader: SignedHousehold;
  let peer: SignedHousehold;
  let expense: Pick<typeof transactions.$inferInsert, "householdId" | "ownerUserId" | "accountId" | "date" | "type" | "name">;

  beforeAll(async () => {
    reader = await createSignedHousehold("fin05-subcategory-ranking", "ZMW");
    peer = await createSignedHousehold("fin05-subcategory-pending-peer", "ZMW");
    await db.insert(householdMembers).values({
      householdId: reader.householdId, userId: peer.userId, role: "member",
    });
    const accountId = await insertAccount(reader);
    const usd = await insertAccount(reader, { currency: "USD" });
    const hidden = await insertAccount(reader, { hideTransactions: true });

    await db.insert(categoryGroups).values([
      { id: groupId, householdId: reader.householdId, name: "Selected expenses", type: "expenses", displayOrder: 0 },
      { id: otherGroupId, householdId: reader.householdId, name: "Other expenses", type: "expenses", displayOrder: 1 },
    ]);
    await db.insert(categories).values([
      ...[...top, target].map(category => ({ ...category, householdId: reader.householdId, groupId })),
      { ...other, householdId: reader.householdId, groupId: otherGroupId },
    ]);
    await request(reader.app).post("/api/investments/fx-rates").set(reader.headers).send({
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.00", date, validThrough: date,
    }).expect(201);

    expense = { householdId: reader.householdId, ownerUserId: reader.userId, accountId,
      date, type: "expense", name: "Synthetic subcategory expense" };
    await db.insert(transactions).values([
      ...top.map(category => ({ ...expense, categoryId: category.id, amount: "10.00", currency: "ZMW" })),
      { ...expense, categoryId: target.id, accountId: usd, amount: "0.50", currency: "USD" },
      { ...expense, categoryId: other.id, amount: "20.00", currency: "ZMW" },
      { ...expense, categoryId: target.id, accountId: hidden, amount: "90.00", currency: null },
      { ...expense, categoryId: target.id, amount: "3.00", currency: "ZMW", isPending: true },
      { ...expense, categoryId: target.id, ownerUserId: peer.userId, amount: "90.00", currency: null,
        isPrivate: true, isPending: true },
      { ...expense, categoryId: other.id, amount: "1.00", currency: "XTS", isPending: true },
    ]);
  }, 30_000);

  afterAll(async () => {
    if (reader) await reader.cleanup();
    if (peer) await peer.cleanup();
  });

  function requestSubcategory(filters: { groupId?: string; categoryId?: string; includePending?: boolean }) {
    return request(reader.app).get("/api/reports/spending/subcategory").set(reader.headers)
      .query({ from: date, to: date, type: "expense", scope: "household", ...filters });
  }

  async function read(filters: { groupId?: string; categoryId?: string } = {}, status = 200) {
    await analyticsCache.invalidateHousehold(reader.householdId);
    return requestSubcategory({ includePending: false, ...filters }).expect(status);
  }

  it("retains the group denominator when a requested category falls below the cap", async () => {
    const selected = await read({ groupId, categoryId: target.id });
    expect(selected.body.data).toMatchObject({
      categoryId: target.id, total: money("101.00"),
      items: [{ id: target.id, label: target.name, value: money("1.00"), percent: 0.99 }],
    });
    const allGroups = await read({ categoryId: target.id });
    expect(allGroups.body.data).toMatchObject({
      total: money("121.00"), items: [{ id: target.id, value: money("1.00"), percent: 0.83 }],
    });

    const group = await read({ groupId });
    expect(group.body.data.total).toEqual(money("101.00"));
    expect(group.body.data.items.map((item: { id: string }) => item.id).sort()).toEqual(top.map(category => category.id).sort());
    const existing = await read({ groupId, categoryId: top[0].id });
    expect(existing.body.data).toMatchObject({
      total: money("101.00"), items: [{ id: top[0].id, value: money("10.00"), percent: 9.9 }],
    });

    const unfiltered = await read();
    expect(unfiltered.body.data.total).toEqual(money("121.00"));
    expect(unfiltered.body.data.items).toHaveLength(10);
    expect(unfiltered.body.data.items[0]).toMatchObject({ id: other.id });
    expect(unfiltered.body.data.items).not.toContainEqual(expect.objectContaining({ id: target.id }));

    for (const categoryId of [randomUUID(), other.id]) {
      const missing = await read({ groupId, categoryId });
      expect(missing.body.data).toMatchObject({ categoryId, total: money("101.00"), items: [] });
    }
    const missingGroup = await read({ groupId: randomUUID(), categoryId: target.id });
    expect(missingGroup.body.data).toMatchObject({ total: money("0.00"), items: [] });
  });

  it("selects a category below the cap using an uppercase UUID", async () => {
    const uppercaseCategoryId = target.id.toUpperCase();
    const selected = await read({ groupId, categoryId: uppercaseCategoryId });
    expect(selected.body.data).toMatchObject({
      categoryId: uppercaseCategoryId, total: money("101.00"),
      items: [{ id: target.id, label: target.name, value: money("1.00"), percent: 0.99 }],
    });
  });

  it("honors explicit pending flags and the signed household preference", async () => {
    const selection = { groupId, categoryId: target.id };
    const postedOnly = {
      total: money("101.00"), items: [{ id: target.id, value: money("1.00"), percent: 0.99 }],
    };
    const withPending = {
      total: money("104.00"), items: [{ id: target.id, value: money("4.00"), percent: 3.85 }],
    };
    const savePendingPreference = (showPendingTransactions: boolean) =>
      request(reader.app).put("/api/settings/preferences").set(reader.headers)
        .send({ showPendingTransactions }).expect(200);

    const defaultReport = await requestSubcategory(selection).expect(200);
    expect(defaultReport.body.data).toMatchObject(withPending);

    const disabled = await savePendingPreference(false);
    expect(disabled.body.data.preferences.showPendingTransactions).toBe(false);
    const savedFalse = await requestSubcategory(selection).expect(200);
    expect(savedFalse.body.data).toMatchObject(postedOnly);
    const explicitTrue = await requestSubcategory({ ...selection, includePending: true }).expect(200);
    expect(explicitTrue.body.data).toMatchObject(withPending);

    const enabled = await savePendingPreference(true);
    expect(enabled.body.data.preferences.showPendingTransactions).toBe(true);
    const savedTrue = await requestSubcategory(selection).expect(200);
    expect(savedTrue.body.data).toMatchObject(withPending);
    const explicitFalse = await requestSubcategory({ ...selection, includePending: false }).expect(200);
    expect(explicitFalse.body.data).toMatchObject(postedOnly);

    const postedAllGroups = await requestSubcategory({ categoryId: target.id, includePending: false }).expect(200);
    expect(postedAllGroups.body.data).toMatchObject({
      total: money("121.00"), items: [{ id: target.id, value: money("1.00"), percent: 0.83 }],
    });
    const unavailable = await requestSubcategory({ categoryId: target.id, includePending: true }).expect(422);
    expect(unavailable.body).toMatchObject({
      success: false, error: { code: "MISSING_FX_RATE", details: { from: "XTS", to: "ZMW", date } },
    });
    expect(unavailable.body).not.toHaveProperty("data");
  });

  it("requires dated FX for all eligible rows in the selected denominator", async () => {
    const { rows } = await db.execute<{ rate: string | null }>(sql`
      SELECT ${resolvedDatedFlowFxRate(reader.householdId, sql`'XTS'::text`, "ZMW", sql`${date}::date`)} AS rate
    `);
    expect(rows).toEqual([{ rate: null }]);
    const [unpriced] = await db.insert(transactions).values({
      ...expense, categoryId: other.id, amount: "1.00", currency: "XTS",
    }).returning({ id: transactions.id });

    try {
      const scoped = await read({ groupId, categoryId: target.id });
      expect(scoped.body.data).toMatchObject({
        total: money("101.00"), items: [{ id: target.id, value: money("1.00"), percent: 0.99 }],
      });
      const unavailable = await read({ categoryId: target.id }, 422);
      expect(unavailable.body).toMatchObject({
        success: false, error: { code: "MISSING_FX_RATE", details: { from: "XTS", to: "ZMW", date } },
      });
      expect(unavailable.body).not.toHaveProperty("data");
    } finally {
      await db.delete(transactions).where(eq(transactions.id, unpriced.id));
    }
  });
});
