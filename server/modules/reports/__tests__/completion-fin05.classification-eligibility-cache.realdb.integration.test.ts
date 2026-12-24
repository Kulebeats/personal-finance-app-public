import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsExpenseClassificationResponse, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { auditLogs, categories, categoryGroups, householdMembers, securityAuditLogs, transactions, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { AnalyticsCache, analyticsCache } from "../../../services/AnalyticsCache";

type Actor = Pick<SignedHousehold, "app" | "headers" | "householdId" | "userId">;

const reportQuery = { from: "2026-02-01", to: "2026-02-28", scope: "household", includePending: false };
const money = (amount: string) => ({ amount, currency: "ZMW" });

function subcategoryReport(actor: Actor) {
  return request(actor.app).get("/api/reports/spending/subcategory").set(actor.headers)
    .query({ ...reportQuery, type: "expense" });
}

function classificationReport(actor: Actor) {
  return request(actor.app).get("/api/reports/expenses/classification").set(actor.headers).query(reportQuery);
}

async function reports(actor: Actor) {
  const subcategory = await subcategoryReport(actor).expect(200);
  const classification = await classificationReport(actor).expect(200);
  expect(subcategory.body.success).toBe(true);
  expect(classification.body.success).toBe(true);
  return {
    subcategory: subcategory.body.data as ReportsSubcategoryBreakdownResponse,
    classification: classification.body.data as ReportsExpenseClassificationResponse,
  };
}

type ReportSet = Awaited<ReturnType<typeof reports>>;
type ExpectedCategory = { id: string; name: string; amount: ReturnType<typeof money> };

function expectTotalsAndCategories(current: ReportSet, total: string, expected: ExpectedCategory[]) {
  expect(current.subcategory.total).toEqual(money(total));
  expect(current.classification.total).toEqual(money(total));
  const subcategories = current.subcategory.items.map(({ id, label, value }) => ({ id, name: label, amount: value }));
  const classified = Object.values(current.classification.classification).flatMap(bucket => bucket.categories);
  for (const entries of [subcategories, classified]) {
    expect(entries).toHaveLength(expected.length);
    expect(entries).toEqual(expect.arrayContaining(expected));
  }
}

function warmBackend(actor: Actor, previous: ReportSet) {
  const priorReads = new Map<string, { data: unknown; generatedAt?: string }>([
    ["subcategoryBreakdown", { data: previous.subcategory, generatedAt: previous.subcategory.generatedAt }],
    ["expenseClassification", { data: previous.classification, generatedAt: previous.classification.generatedAt }],
  ]);
  const stored = new Map<string, unknown>();
  const read = vi.fn((key: string) => {
    const [, endpoint, householdId, userId] = key.split(":");
    const previousRead = householdId === actor.householdId && userId === actor.userId
      ? priorReads.get(endpoint)
      : undefined;
    return previousRead ?? stored.get(key) ?? null;
  });
  const write = vi.fn((key: string, value: unknown) => { stored.set(key, value); });
  const assertCurrent = vi.fn();
  const cache = new AnalyticsCache({
    assertCurrent,
    async getJson<T>(key: string): Promise<T | null> {
      return read(key) as T | null;
    },
    async setJson<T>(key: string, value: T) {
      write(key, value);
    },
    invalidate: async () => 0,
  });
  return { cache, read, write, assertCurrent };
}

describe("FIN-05 signed classification and subcategory live eligibility", () => {
  it.each(["custody", "hideTransactions"] as const)("rechecks peer %s and subsequent household-scope authority", async change => {
    const owner = await createSignedHousehold("fin05-live-classes-owner", "ZMW");
    const userId = randomUUID();
    try {
      const email = `fin05-live-classes-admin-${userId}@example.invalid`;
      const password = "SyntheticFin05ClassificationAdmin123!";
      await db.insert(users).values({
        id: userId, email, username: `class-admin-${userId}`, passwordHash: await hashPassword(password), emailVerified: true,
      });
      await db.insert(householdMembers).values({ householdId: owner.householdId, userId, role: "admin" });
      const login = await request(owner.app).post("/api/auth/login").send({ email, password }).expect(200);
      const reader: Actor = {
        app: owner.app, householdId: owner.householdId, userId,
        headers: {
          Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
          "X-Capital-Subject": userId, "X-Capital-Household": owner.householdId,
        },
      };

      const keptAccount = await insertAccount(owner);
      const withdrawnAccount = await insertAccount(owner);
      const groupId = randomUUID();
      const keep = { id: randomUUID(), name: "Visible classification category", amount: money("10.25") };
      const withdraw = { id: randomUUID(), name: "Withdrawn classification category", amount: money("40.50") };
      await db.insert(categoryGroups).values({ id: groupId, householdId: owner.householdId, name: "Synthetic classification expenses",
        type: "expenses", displayOrder: 0 });
      await db.insert(categories).values([keep, withdraw].map(({ id, name }, displayOrder) => ({
        id, name, groupId, displayOrder, householdId: owner.householdId,
      })));
      const expense = { householdId: owner.householdId, ownerUserId: owner.userId, type: "expense" as const,
        currency: "ZMW", date: "2026-02-10", name: "Synthetic classification expense", isPending: false };
      await db.insert(transactions).values([
        { ...expense, accountId: keptAccount, categoryId: keep.id, amount: keep.amount.amount },
        { ...expense, accountId: withdrawnAccount, categoryId: withdraw.id, amount: withdraw.amount.amount },
      ]);

      const before = await reports(reader);
      expectTotalsAndCategories(before, "50.75", [keep, withdraw]);
      expect(before.subcategory.generatedAt).toEqual(expect.any(String));
      expect(before.classification.generatedAt).toEqual(expect.any(String));

      const { cache, read, write, assertCurrent } = warmBackend(reader, before);
      const controlParams = { scope: "household", userId, fixture: "classification-warm-backend-control" };
      const computeControl = vi.fn(async () => ({ control: "warm" }));
      const control = await cache.getOrCompute("dashboard", owner.householdId, controlParams, computeControl);
      await expect(cache.getOrCompute("dashboard", owner.householdId, controlParams, computeControl)).resolves.toEqual(control);
      expect(computeControl).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
      read.mockClear();
      write.mockClear();
      assertCurrent.mockClear();

      const binding = vi.spyOn(analyticsCache, "getOrCompute").mockImplementation(cache.getOrCompute.bind(cache));
      try {
        const accountUrl = `/api/accounts/${withdrawnAccount}`;
        const updated = change === "custody"
          ? await request(owner.app).put(accountUrl).set(owner.headers).send({ isPrivate: true }).expect(200)
          : await request(owner.app).patch(`${accountUrl}/settings`).set(owner.headers).send({ hideTransactions: true }).expect(200);
        expect(updated.body.data).toMatchObject({
          id: withdrawnAccount, ...(change === "custody" ? { isPrivate: true } : { hideTransactions: true }),
        });

        expectTotalsAndCategories(await reports(reader), "10.25", [keep]);
        expect(assertCurrent).toHaveBeenCalledTimes(4);
        expect(read).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        binding.mockClear();

        const demoted = await request(owner.app).put(`/api/household/members/${userId}/role`)
          .set(owner.headers).send({ role: "member" }).expect(200);
        expect(demoted.body.data.member).toMatchObject({ role: "member" });
        for (const response of [
          await subcategoryReport(reader).expect(403),
          await classificationReport(reader).expect(403),
        ]) {
          expect(response.body).toMatchObject({ success: false, error: { code: "FORBIDDEN" } });
          expect(response.body).not.toHaveProperty("data");
        }
        expect(binding).not.toHaveBeenCalled();
        expect(assertCurrent).toHaveBeenCalledTimes(4);
      } finally {
        binding.mockRestore();
      }
    } finally {
      await owner.cleanup(async () => {
        await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [userId]);
        await db.delete(householdMembers).where(eq(householdMembers.userId, userId));
        await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
        await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
        await db.delete(users).where(eq(users.id, userId));
      });
    }
  }, 30_000);
});
