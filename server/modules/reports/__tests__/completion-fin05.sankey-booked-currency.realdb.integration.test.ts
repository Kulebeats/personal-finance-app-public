import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { categories, categoryGroups, householdMembers, households, transactionSplits, transactions, users } from "@shared/schema";
import type { ReportsSankeyResponse } from "@shared/reports";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { compositeReportRepository } from "../../../repositories/reports/CompositeReportRepository";
import { AnalyticsCache, analyticsCache } from "../../../services/AnalyticsCache";

const modes = ["income_to_expense_groups", "account_to_expense_groups", "expense_groups_to_categories"] as const;
const start = "2026-09-10";
const refundDay = "2026-09-11";
const password = "SyntheticSankeyMember123!";
const memberId = randomUUID();
const groupA = randomUUID();
const groupB = randomUUID();
const categoryA = randomUUID();
const categoryB = randomUUID();
const money = (amount: string) => ({ amount, currency: "ZAR" });
const totals = (income: string, expenses: string, savings: string) => ({
  income: money(income), expenses: money(expenses), savings: money(savings),
});

type Actor = Pick<SignedHousehold, "app" | "headers">;
type Posting = typeof transactions.$inferInsert;
type Mode = (typeof modes)[number];

function report(actor: Actor, day: string, params: {
  to?: string; mode?: Mode; scope?: "mine" | "household"; includeTransfers?: boolean; includePending?: boolean;
} = {}) {
  return request(actor.app).get("/api/reports/sankey").set(actor.headers)
    .query({ from: day, to: day, mode: modes[0], scope: "household", includeTransfers: false, includePending: false, ...params });
}

function expectUnavailable(body: unknown) {
  expect(body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
  expect(body).not.toHaveProperty("data");
  expect(body).not.toHaveProperty("error.details");
}

function offerCachedReport(data: ReportsSankeyResponse & { generatedAt: string }) {
  // Reuse a genuine previous response even with a Redis-free test application.
  // Accessing the old cache path will return it for the identical mounted GET.
  const cache = new AnalyticsCache({
    assertCurrent() {},
    async getJson<T>() {
      return { data, generatedAt: data.generatedAt } as T;
    },
    async setJson() {},
    async invalidate() { return 0; },
  });
  return vi.spyOn(analyticsCache, "getOrCompute").mockImplementation(cache.getOrCompute.bind(cache));
}

describe("FIN-05 signed Sankey reports price eligible allocations in their booked currency", () => {
  let owner: SignedHousehold;
  let other: SignedHousehold;
  let member: Actor;
  let currentZmw: string;

  function posting(date: string, type: Posting["type"], amount: string, overrides: Partial<Posting> = {}): Posting {
    return {
      householdId: owner.householdId, accountId: currentZmw, ownerUserId: owner.userId,
      date, type, amount, currency: "ZAR", name: "Synthetic Sankey posting", ...overrides,
    };
  }

  beforeAll(async () => {
    owner = await createSignedHousehold("fin05-sankey", "ZAR");
    other = await createSignedHousehold("fin05-sankey-other", "ZAR");
    currentZmw = await insertAccount(owner, { currency: "ZMW" });
    const email = `fin05-sankey-member-${memberId}@example.invalid`;
    await db.insert(users).values({
      id: memberId, email, username: `sankey-${memberId}`, passwordHash: await hashPassword(password), emailVerified: true,
    });
    await db.insert(householdMembers).values({ householdId: owner.householdId, userId: memberId, role: "member" });
    const login = await request(owner.app).post("/api/auth/login").send({ email, password }).expect(200);
    member = { app: owner.app, headers: {
      Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
      "X-Capital-Subject": memberId, "X-Capital-Household": owner.householdId,
    } };
    await db.insert(categoryGroups).values([
      { id: groupA, householdId: owner.householdId, type: "expenses", name: "Sankey group A", displayOrder: 0 },
      { id: groupB, householdId: owner.householdId, type: "expenses", name: "Sankey group B", displayOrder: 1 },
    ]);
    await db.insert(categories).values([
      { id: categoryA, householdId: owner.householdId, groupId: groupA, name: "Sankey category A", displayOrder: 0 },
      { id: categoryB, householdId: owner.householdId, groupId: groupB, name: "Sankey category B", displayOrder: 1 },
    ]);
    for (const [date, rate] of [[start, "2.50"], [refundDay, "1.50"]]) {
      await request(owner.app).post("/api/investments/fx-rates").set(owner.headers)
        .send({ fromCurrency: "USD", toCurrency: "ZAR", date, validThrough: date, rate }).expect(201);
    }
  }, 30_000);

  afterAll(async () => {
    if (owner) await owner.cleanup(undefined, true);
    if (other) await other.cleanup(undefined, true);
    await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [memberId]);
    await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1", [memberId]);
    await db.delete(users).where(eq(users.id, memberId));
  });

  it("uses the booking day and booked USD, including a legacy lowercase code, in all three modes", async () => {
    const parentId = randomUUID();
    await db.insert(transactions).values([
      posting(start, "income", "40.00", { currency: "USD" }),
      posting(start, "expense", "12.00", { id: parentId, currency: "USD" }),
      posting(refundDay, "expense", "-2.00", { currency: "usd", categoryId: categoryA }),
    ]);
    await db.insert(transactionSplits).values([
      { transactionId: parentId, categoryId: categoryA, amount: "7.00" },
      { transactionId: parentId, categoryId: categoryB, amount: "5.00" },
    ]);

    for (const mode of modes) {
      const response = await report(owner, start, { to: refundDay, mode }).expect(200);
      const data: ReportsSankeyResponse = response.body.data;
      expect(data.range.baseCurrency).toBe("ZAR");
      expect(data.totals).toEqual(totals("100.00", "27.00", "73.00"));
      const targets = mode === "expense_groups_to_categories"
        ? [`category:${categoryA}`, `category:${categoryB}`]
        : [`categoryGroup:${groupA}`, `categoryGroup:${groupB}`];
      expect(data.sankey.links).toEqual(expect.arrayContaining([
        expect.objectContaining({ target: targets[0], value: money("14.50") }),
        expect.objectContaining({ target: targets[1], value: money("12.50") }),
      ]));
      const expected = [money("12.50"), money("14.50")];
      if (mode === "income_to_expense_groups") expected.push(money("73.00"));
      expect(data.sankey.links.map(link => link.value).sort((a, b) => a.amount.localeCompare(b.amount))).toEqual(expected);
    }
  });

  it.each([
    ["missing income", "2026-09-12", "income", null, "5.00"],
    ["missing split parent", "2026-09-13", "expense", null, "5.00"],
    ["missing signed refund", "2026-09-14", "expense", null, "-5.00"],
    ["malformed expense", "2026-09-15", "expense", "1$Z", "5.00"],
  ] as const)("refuses a selected %s in every mode", async (scenario, date, type, currency, amount) => {
    const id = randomUUID();
    await db.insert(transactions).values(posting(date, type, amount, { id, currency }));
    if (scenario === "missing split parent") {
      await db.insert(transactionSplits).values([
        { transactionId: id, categoryId: categoryA, amount: "3.00" },
        { transactionId: id, categoryId: categoryB, amount: "2.00" },
      ]);
    }
    for (const mode of modes) expectUnavailable((await report(owner, date, { mode }).expect(422)).body);
  });

  it("retains the known booked currency and date on a missing-rate refusal", async () => {
    const date = "2025-04-08";
    await db.insert(transactions).values(posting(date, "expense", "5.00", { currency: "XTS" }));
    for (const mode of modes) {
      const response = await report(owner, date, { mode }).expect(422);
      expect(response.body).toMatchObject({
        success: false, error: { code: "MISSING_FX_RATE", details: { from: "XTS", to: "ZAR", date } },
      });
      expect(response.body).not.toHaveProperty("data");
    }
  });

  it("refuses a missing saved reporting currency", async () => {
    await db.update(households).set({ currency: null }).where(eq(households.id, other.householdId));
    try {
      expectUnavailable((await report(other, "2026-09-16").expect(422)).body);
    } finally {
      await db.update(households).set({ currency: "ZAR" }).where(eq(households.id, other.householdId));
    }
  });

  it("uses the same visibility and flow selection for unit checks, FX and totals", async () => {
    const date = "2025-04-09";
    const hidden = await insertAccount(owner, { hideTransactions: true });
    const privateAccount = await insertAccount(owner, { isPrivate: true, ownerUserId: memberId });
    const retired = await insertAccount(owner, { deletedAt: new Date() });
    const otherAccount = await insertAccount(other);
    const liability = await insertAccount(owner, { type: "credit", isAsset: false });
    const asset = await insertAccount(owner);
    await db.insert(transactions).values([
      posting(date, "expense", "10.00", { categoryId: categoryA }),
      posting(date, "expense", "90.00", { accountId: hidden, currency: null }),
      posting(date, "expense", "80.00", { accountId: retired, currency: null }),
      posting(date, "expense", "70.00", { accountId: retired }),
      posting(date, "expense", "90.00", { accountId: privateAccount, currency: null }),
      posting(date, "expense", "90.00", { isPrivate: true, ownerUserId: memberId, currency: null }),
      posting(date, "expense", "90.00", { accountId: otherAccount, householdId: other.householdId, ownerUserId: other.userId, currency: null }),
      posting(date, "expense", "90.00", { accountId: otherAccount, currency: null }),
      posting(date, "expense", "90.00", { isPending: true, currency: null }),
      posting(date, "expense", "90.00", { isExcludedFromReports: true, currency: null }),
      posting(date, "expense", "90.00", { deletedAt: new Date(), currency: null }),
      posting(date, "balance_adjustment", "90.00", { currency: "XTS" }),
      posting(date, "transfer", "90.00", { transferAccountId: liability, isTransferIn: false, currency: "XTS" }),
      posting(date, "transfer", "90.00", { transferAccountId: asset, isTransferIn: false, currency: null }),
    ]);
    for (const mode of modes) {
      const standard = await report(owner, date, { mode }).expect(200);
      expect(standard.body.data.totals).toEqual(totals("0.00", "10.00", "-10.00"));
    }
    expectUnavailable((await report(owner, date, { includeTransfers: true }).expect(422)).body);
    expectUnavailable((await report(owner, date, { includePending: true }).expect(422)).body);

    const debtOnlyDay = "2025-04-10";
    await db.insert(transactions).values(posting(debtOnlyDay, "transfer", "90.00", {
      transferAccountId: liability, isTransferIn: false, currency: "XTS",
    }));
    const debtOnly = await report(owner, debtOnlyDay, { includeTransfers: true }).expect(200);
    expect(debtOnly.body.data.totals).toEqual(totals("0.00", "0.00", "0.00"));
  });

  it("keeps foreign category and group labels out of every mode while preserving their eligible amounts", async () => {
    const date = "2026-09-23";
    const foreignGroup = randomUUID();
    const foreignCategory = randomUUID();
    const localCategory = randomUUID();
    const splitParent = randomUUID();
    await db.insert(categoryGroups).values({
      id: foreignGroup, householdId: other.householdId, name: "Foreign Sankey group", type: "expenses", displayOrder: 0,
    });
    await db.insert(categories).values([
      { id: foreignCategory, householdId: other.householdId, groupId: foreignGroup, name: "Foreign Sankey category", displayOrder: 0 },
      { id: localCategory, householdId: owner.householdId, groupId: foreignGroup, name: "Local category with foreign group", displayOrder: 2 },
    ]);
    await db.insert(transactions).values([
      posting(date, "income", "20.00"),
      posting(date, "expense", "2.00", { categoryId: categoryA }),
      posting(date, "expense", "3.00", { categoryId: foreignCategory }),
      posting(date, "expense", "5.00", { id: splitParent }),
    ]);
    await db.insert(transactionSplits).values([
      { transactionId: splitParent, categoryId: foreignCategory, amount: "1.00" },
      { transactionId: splitParent, categoryId: localCategory, amount: "4.00" },
    ]);
    for (const mode of modes) {
      const response = await report(owner, date, { mode }).expect(200);
      expect(response.body.data.totals).toEqual(totals("20.00", "10.00", "10.00"));
      for (const foreign of [foreignCategory, foreignGroup, "Foreign Sankey group", "Foreign Sankey category"]) {
        expect(response.text).not.toContain(foreign);
      }
      const data: ReportsSankeyResponse = response.body.data;
      if (mode === "expense_groups_to_categories") {
        expect(data.sankey.links).toEqual(expect.arrayContaining([
          expect.objectContaining({ target: `category:${categoryA}`, value: money("2.00") }),
          expect.objectContaining({ source: "categoryGroup:uncategorized", target: "category:uncategorized", value: money("4.00") }),
          expect.objectContaining({ source: "categoryGroup:uncategorized", target: `category:${localCategory}`, value: money("4.00") }),
        ]));
      } else {
        expect(data.sankey.links).toEqual(expect.arrayContaining([
          expect.objectContaining({ target: `categoryGroup:${groupA}`, value: money("2.00") }),
          expect.objectContaining({ target: "categoryGroup:uncategorized", value: money("8.00") }),
        ]));
      }
    }
  });

  it("preserves the mounted mine default for members, view-only users and professionals", async () => {
    const date = "2026-09-24";
    const membership = and(eq(householdMembers.householdId, owner.householdId), eq(householdMembers.userId, memberId));
    await db.insert(transactions).values([
      posting(date, "expense", "7.00"),
      posting(date, "expense", "3.00", { ownerUserId: memberId }),
    ]);
    try {
      for (const role of ["member", "view_only", "professional"] as const) {
        await db.update(householdMembers).set({ role }).where(membership);
        const mine = await report(member, date, { scope: undefined }).expect(200);
        expect(mine.body.data.totals).toEqual(totals("0.00", "3.00", "-3.00"));
        const household = await report(member, date, { scope: "household" }).expect(403);
        expect(household.body).toMatchObject({ success: false, error: { code: "FORBIDDEN" } });
      }
    } finally {
      await db.update(householdMembers).set({ role: "member" }).where(membership);
    }
  });

  it.each(["role downgrade", "membership removal"] as const)(
    "refuses a signed request after %s between admission and the read snapshot",
    async change => {
      const date = change === "role downgrade" ? "2026-09-25" : "2026-09-26";
      const scope = change === "role downgrade" ? "household" : "mine";
      const membership = and(eq(householdMembers.householdId, owner.householdId), eq(householdMembers.userId, memberId));
      await db.insert(transactions).values([
        posting(date, "expense", "7.00"),
        posting(date, "expense", "3.00", { ownerUserId: memberId }),
      ]);
      const { promise, resolve } = Promise.withResolvers<void>();
      const original = compositeReportRepository.getSankey.bind(compositeReportRepository);
      let admitted = false;
      let restoreBarrier: (() => void) | undefined;
      const startRequest = () => report(member, date, { scope }).then(response => response);
      let pending: ReturnType<typeof startRequest> | undefined;
      try {
        if (scope === "household") await db.update(householdMembers).set({ role: "admin" }).where(membership);
        const control = await report(member, date, { scope }).expect(200);
        expect(control.body.data.totals.expenses).toEqual(money(scope === "household" ? "10.00" : "3.00"));

        const barrier = vi.spyOn(compositeReportRepository, "getSankey").mockImplementationOnce(async (...args) => {
          admitted = true;
          await promise;
          return original(...args);
        });
        restoreBarrier = () => barrier.mockRestore();
        pending = startRequest();
        await vi.waitFor(() => expect(admitted).toBe(true), { timeout: 5000 });
        if (change === "role downgrade") {
          await db.update(householdMembers).set({ role: "member" }).where(membership);
        } else {
          await db.delete(householdMembers).where(membership);
        }
        // The request must fail authorization before revealing the bad reporting currency.
        await db.update(households).set({ currency: null }).where(eq(households.id, owner.householdId));
        resolve();
        const response = await pending;
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ success: false, error: { code: "FORBIDDEN" } });
        expect(response.body).not.toHaveProperty("data");
      } finally {
        resolve();
        if (pending) await Promise.allSettled([pending]);
        restoreBarrier?.();
        await db.update(households).set({ currency: "ZAR" }).where(eq(households.id, owner.householdId));
        await db.insert(householdMembers).values({ householdId: owner.householdId, userId: memberId, role: "member" })
          .onConflictDoUpdate({ target: [householdMembers.householdId, householdMembers.userId], set: { role: "member" } });
      }
      const recovered = await report(member, date, { scope: "mine" }).expect(200);
      expect(recovered.body.data.totals).toEqual(totals("0.00", "3.00", "-3.00"));
    },
    15_000,
  );

  it("rechecks visibility when an account goes private after a successful member report", async () => {
    const date = "2026-09-20";
    const privateAfterRead = await insertAccount(owner);
    await db.insert(transactions).values([
      posting(date, "expense", "4.00", { ownerUserId: memberId }),
      posting(date, "expense", "6.00", { accountId: privateAfterRead, ownerUserId: memberId }),
    ]);
    const first = await report(member, date, { scope: "mine" }).expect(200);
    expect(first.body.data.totals).toEqual(totals("0.00", "10.00", "-10.00"));
    const warm = offerCachedReport(first.body.data);
    try {
      const update = await request(owner.app).put(`/api/accounts/${privateAfterRead}`).set(owner.headers)
        .send({ isPrivate: true }).expect(200);
      expect(update.body.data).toMatchObject({ id: privateAfterRead, isPrivate: true });
      const current = await report(member, date, { scope: "mine" }).expect(200);
      expect(current.body.data.totals).toEqual(totals("0.00", "4.00", "-4.00"));
    } finally {
      warm.mockRestore();
    }
    const ownerRead = await report(owner, date).expect(200);
    expect(ownerRead.body.data.totals).toEqual(totals("0.00", "10.00", "-10.00"));
  });

  it("returns a refusal after unhide even when the member's identical report has a cached success", async () => {
    const date = "2026-09-21";
    const hidden = await insertAccount(owner, { hideTransactions: true });
    await db.insert(transactions).values([
      posting(date, "expense", "4.00", { ownerUserId: memberId }),
      posting(date, "expense", "6.00", { accountId: hidden, ownerUserId: memberId, currency: null }),
    ]);
    const first = await report(member, date, { scope: "mine" }).expect(200);
    expect(first.body.data.totals).toEqual(totals("0.00", "4.00", "-4.00"));
    const warm = offerCachedReport(first.body.data);
    try {
      await request(owner.app).patch(`/api/accounts/${hidden}/settings`).set(owner.headers)
        .send({ hideTransactions: false }).expect(200);
      expectUnavailable((await report(member, date, { scope: "mine" }).expect(422)).body);
      await request(owner.app).patch(`/api/accounts/${hidden}/settings`).set(owner.headers)
        .send({ hideTransactions: true }).expect(200);
      const recovered = await report(member, date, { scope: "mine" }).expect(200);
      expect(recovered.body.data.totals).toEqual(totals("0.00", "4.00", "-4.00"));
    } finally {
      warm.mockRestore();
    }
  });
});
