import { randomUUID } from "node:crypto";
import { Client } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { accounts, auditLogs, budgets, budgetPeriods, categories, dataExports, householdMembers, households, transactions } from "@shared/schema";
import { db } from "../../../db";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const categoryId = randomUUID(), budgetId = randomUUID();
const comparisonPath = "/api/reports/cashflow/budget?from=2026-10-01&to=2026-10-31&interval=month&scope=household";
const csvFileName = "budget_comparison_2026-10-01_2026-10-31.csv";

async function storeComparisonExport(userId: string) {
  const [item] = await db.insert(dataExports).values({ householdId: a, userId, exportType: "budget", fileFormat: "csv", status: "completed",
    dateRangeStart: "2026-10-01", dateRangeEnd: "2026-10-31", recordCount: 1,
    parameters: { reportType: "budget", format: "csv", startDate: "2026-10-01", endDate: "2026-10-31", interval: "month", scope: "household",
      includeCharts: false, includeForecast: false, forecastMonths: 3 } }).returning();
  return item;
}

function exportAudits(exportId: string) {
  return db.select().from(auditLogs).where(and(eq(auditLogs.entityId, exportId), eq(auditLogs.entityType, "data_export")));
}

function expectRefusal(response: request.Response, code: "FORBIDDEN" | "CONFLICT", message: string) {
  expect(response.headers["content-type"]).toMatch(/^application\/json\b/);
  expect(response.headers["content-disposition"]).toBeUndefined();
  expect(response.body).toEqual({ success: false, error: { code, message, timestamp: expect.any(String) } });
}

async function clean() {
  await db.delete(dataExports).where(eq(dataExports.householdId, a));
  await db.delete(budgets).where(eq(budgets.householdId, a));
  await db.delete(categories).where(eq(categories.householdId, a));
}
describe("budget comparison JSON and CSV bind source, audience and limits to one snapshot", () => {
  beforeAll(async () => { await start(); }, 20_000);
  beforeEach(async () => {
    await db.insert(households).values({ id: a, name: "Snapshot household", currency: "ZMW" }).onConflictDoNothing();
    await db.update(households).set({ currency: "ZMW" }).where(eq(households.id, a));
    await resetAccountsAndMembership(); await clean();
    await db.insert(categories).values({ id: categoryId, householdId: a, name: "Coherent category", displayOrder: 0 });
    await db.insert(budgets).values({ id: budgetId, householdId: a, categoryId, name: "Coherent limit", amount: "100", currency: "ZMW" });
    await db.insert(transactions).values({ householdId: a, accountId: ids.sharedAccount, categoryId, ownerUserId: actors.get("member")!.id,
      name: "Initially visible source", amount: "20", currency: "ZMW", type: "expense", date: "2026-10-15" });
  });
  afterEach(async () => { vi.restoreAllMocks(); await clean(); });
  afterAll(async () => { await clean(); await stop(); });

  for (const transport of ["JSON", "CSV"] as const) for (const withdrawal of ["account", "membership"] as const) {
    it.each(["ZMW", "USD"] as const)(`${transport} does not combine old actuals with a new %s override after ${withdrawal} withdrawal`, async currency => {
      const actor = actors.get("admin")!;
      const stored = transport === "CSV" ? await storeComparisonExport(actor.id) : undefined;
      const path = stored ? `/api/reports/exports/${stored.id}?download=true` : comparisonPath;
      const get = () => request(app).get(path).set("Cookie", actor.cookie);
      const actual = Client.prototype.query;
      let change: "waiting" | "changing" | "committed" = "waiting";
      vi.spyOn(Client.prototype, "query").mockImplementation(function(this: Client, ...args: unknown[]) {
        const command = args[0], text = typeof command === "string" ? command : command && typeof command === "object" && "text" in command ? String(command.text) : "";
        if (change === "waiting" && /^\s*select\b/i.test(text) && /from\s+"budgets"/i.test(text)) {
          change = "changing";
          return (async () => {
            if (withdrawal === "account") {
              const updated = await db.update(accounts).set({ isPrivate: true }).where(eq(accounts.id, ids.sharedAccount))
                .returning({ id: accounts.id, isPrivate: accounts.isPrivate });
              expect(updated).toEqual([{ id: ids.sharedAccount, isPrivate: true }]);
            } else {
              const removed = await db.delete(householdMembers).where(and(eq(householdMembers.householdId, a), eq(householdMembers.userId, actor.id)))
                .returning({ userId: householdMembers.userId });
              expect(removed).toEqual([{ userId: actor.id }]);
            }
            await db.insert(budgetPeriods).values({ budgetId, startDate: "2026-10-01", endDate: "2026-10-31", budgetAmount: "1000", currency });
            change = "committed";
            return Reflect.apply(actual, this, args);
          })();
        }
        return Reflect.apply(actual, this, args);
      } as typeof Client.prototype.query);
      if (!stored) {
        const prior = await get().expect(200); expect(change).toBe("committed");
        expect(prior.body.data.comparison).toMatchObject([{ actual: { amount: "20.00", currency: "ZMW" }, budgeted: { amount: "100.00", currency: "ZMW" } }]);
        if (withdrawal === "membership") await get().expect(404);
        else expect((await get().expect(200)).body.data.comparison).toEqual([]);
        return;
      }
      if (withdrawal === "membership") {
        // Publication rechecks the current grant after generating the report.
        const refused = await get().expect(403); expect(change).toBe("committed");
        expectRefusal(refused, "FORBIDDEN", "Report access unavailable");
        expect(await exportAudits(stored.id)).toEqual([]);
        await get().expect(404);
        return;
      }

      const stale = await get().expect(409); expect(change).toBe("committed");
      expectRefusal(stale, "CONFLICT", "Report sources changed. Retry the export.");
      expect(await exportAudits(stored.id)).toEqual([]);
      expect(await db.select().from(dataExports).where(eq(dataExports.id, stored.id))).toEqual([stored]);

      const current = await get().expect(200).expect("Content-Type", "text/csv; charset=utf-8")
        .expect("Content-Disposition", `attachment; filename="${csvFileName}"`);
      expect(current.text).toBe("");
      expect(await exportAudits(stored.id)).toEqual([expect.objectContaining({
        householdId: a, userId: actor.id, action: "PROCESS",
        details: { exportType: "budget", fileFormat: "csv", recordCount: 0,
          dateRangeStart: "2026-10-01", dateRangeEnd: "2026-10-31", fileName: csvFileName },
      })]);
      expect(await db.select().from(dataExports).where(eq(dataExports.id, stored.id))).toEqual([stored]);
    });
  }
  for (const transport of ["JSON", "CSV"] as const) {
    it.each(["valid", "missing", "null", "malformed"] as const)(`${transport} denies a withdrawn actor uniformly before inspecting %s household currency`, async state => {
      const actor = actors.get("admin")!;
      const stored = transport === "CSV" ? await storeComparisonExport(actor.id) : undefined;
      const path = stored ? `/api/reports/exports/${stored.id}?download=true` : comparisonPath;
      const actual = Client.prototype.query;
      let withdrawal: "waiting" | "changing" | "committed" = "waiting", currencyReads = 0;
      vi.spyOn(Client.prototype, "query").mockImplementation(function(this: Client, ...args: unknown[]) {
        const command = args[0], text = typeof command === "string" ? command : command && typeof command === "object" && "text" in command ? String(command.text) : "";
        if (withdrawal !== "waiting" && /^\s*(select|with)\b/i.test(text)
          && /\b(?:from|join)\s+(?:(?:"public"|public)\.)?"?households"?(?=\s|[,;)]|$)/i.test(text)
          && /\bcurrency\b|\bselect\s+(?:[\w".]+\.)?\*/i.test(text)) currencyReads++;
        if (withdrawal === "waiting" && /^\s*begin\b/i.test(text) && /repeatable read/i.test(text) && /read only/i.test(text)) {
          withdrawal = "changing";
          return (async () => {
            const removed = await db.delete(householdMembers).where(and(eq(householdMembers.householdId, a), eq(householdMembers.userId, actor.id)))
              .returning({ userId: householdMembers.userId });
            expect(removed).toEqual([{ userId: actor.id }]);
            if (state === "missing") {
              const removedHousehold = await db.delete(households).where(eq(households.id, a)).returning({ id: households.id });
              expect(removedHousehold).toEqual([{ id: a }]);
            } else if (state !== "valid") {
              const currency = state === "null" ? null : "usd";
              const updated = await db.update(households).set({ currency }).where(eq(households.id, a)).returning({ currency: households.currency });
              expect(updated).toEqual([{ currency }]);
            }
            withdrawal = "committed";
            return Reflect.apply(actual, this, args);
          })();
        }
        return Reflect.apply(actual, this, args);
      } as typeof Client.prototype.query);
      const response = await request(app).get(path).set("Cookie", actor.cookie).expect(403);
      expect(withdrawal).toBe("committed");
      expect(currencyReads).toBe(0);
      expectRefusal(response, "FORBIDDEN", stored ? "Report access unavailable" : "Budget comparison access denied");
      if (stored) expect(await exportAudits(stored.id)).toEqual([]);
    });
  }
});
