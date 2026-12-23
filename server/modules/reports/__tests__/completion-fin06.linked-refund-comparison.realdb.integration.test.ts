/**
 * FIN-06 / R10.1: Budget Comparison nets linked refunds as Budgets do, its CSV
 * equals its JSON, and a link change refuses a CSV that is still being built.
 */
import { parse } from "csv-parse/sync";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dataExports, transactionRefundLinks, transactions } from "@shared/schema";
import { db } from "../../../db";
import { a, actors, app, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import {
  acceptanceRows, clean, dining, groceries, link, row, seed, unbudgeted,
} from "../../budgets/__tests__/completion-fin06.linked-refund.fixture";
import { reportsExportService } from "../reports.export.service";

type Reader = "owner" | "member";
const SEPTEMBER = { from: "2026-09-01", to: "2026-09-30" }, OCTOBER = { from: "2026-10-01", to: "2026-10-31" };
const GROCERIES = "FIN-06 groceries", DINING = "FIN-06 dining", OUTSIDE = "FIN-06 outside budgets";
const scopeOf = (role: Reader) => role === "owner" ? "household" : "mine";

const report = (range = SEPTEMBER, role: Reader = "owner") => request(app)
  .get(`/api/reports/cashflow/budget?from=${range.from}&to=${range.to}&interval=month&scope=${scopeOf(role)}`)
  .set("Cookie", actors.get(role)!.cookie);

async function storedExport(range = SEPTEMBER, role: Reader = "owner") {
  const [item] = await db.insert(dataExports).values({ userId: actors.get(role)!.id, householdId: a, exportType: "budget",
    fileFormat: "csv", dateRangeStart: range.from, dateRangeEnd: range.to, status: "completed", recordCount: 0,
    parameters: { reportType: "budget", format: "csv", startDate: range.from, endDate: range.to, interval: "month",
      scope: scopeOf(role), includeCharts: false, includeForecast: false, forecastMonths: 3, includePending: false } })
    .returning({ id: dataExports.id });
  return item.id;
}
const download = (id: string, role: Reader = "owner") => request(app).get(`/api/reports/exports/${id}?download=true`)
  .set("Cookie", actors.get(role)!.cookie);

const csvActuals = (content: string) => Object.fromEntries((parse(content, { columns: true, skip_empty_lines: true }) as Record<string, string>[])
  .map(item => [item.category, item.actual]));
async function reportActuals(range = SEPTEMBER, role: Reader = "owner") {
  const { comparison } = (await report(range, role).expect(200)).body.data as { comparison: Array<{ categoryName: string; actual: { amount: string } }> };
  return Object.fromEntries(comparison.map(item => [item.categoryName, item.actual.amount]));
}
/** The JSON figures, once the signed CSV has been shown to hold the same ones. */
async function actuals(range = SEPTEMBER, role: Reader = "owner") {
  const json = await reportActuals(range, role);
  expect(csvActuals((await download(await storedExport(range, role), role).expect(200)).text)).toEqual(json);
  return json;
}

describe("FIN-06 linked refunds in Budget Comparison and its CSV", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => { await db.delete(dataExports).where(eq(dataExports.householdId, a)); await seed(); });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await db.delete(dataExports).where(eq(dataExports.householdId, a)); await clean(); await stop(); });

  it("reports the refund against the original month and rate, and leaves an unlinked one out", async () => {
    const { original, refund } = await acceptanceRows();
    expect(await actuals(SEPTEMBER)).toEqual({ [GROCERIES]: "200.00" });
    expect(await actuals(OCTOBER)).toEqual({ [GROCERIES]: "60.00" });
    await link(refund, original);
    expect(await actuals(SEPTEMBER)).toEqual({ [GROCERIES]: "150.00" });
    expect(await actuals(OCTOBER)).toEqual({ [GROCERIES]: "60.00" });
  });

  it("shares a refund across splits, then drops the categories once the original is fully refunded", async () => {
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense",
      splits: [[groceries, "33.33"], [dining, "33.33"], [unbudgeted, "33.34"]] });
    await link(await row({ amount: "10", date: "2026-10-12", type: "income" }), original);
    expect(await actuals()).toEqual({ [GROCERIES]: "30.00", [DINING]: "29.99", [OUTSIDE]: "30.01" });
    await link(await row({ amount: "90", date: "2026-10-13", type: "income" }), original);
    expect(await actuals()).toEqual({});
  });

  it("follows the report exclusion of the refund, not its budget exclusion", async () => {
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense" });
    await link(await row({ amount: "25", date: "2026-10-12", type: "income", excludedFromReports: true }), original);
    expect(await actuals()).toEqual({ [GROCERIES]: "100.00" });
    await link(await row({ amount: "10", date: "2026-10-12", type: "income", excludedFromBudget: true }), original);
    expect(await actuals()).toEqual({ [GROCERIES]: "90.00" });
  });

  it("nets by the owner of the expense in the personal scope, and hides a private pair from others", async () => {
    const mine = await row({ amount: "100", date: "2026-09-10", type: "expense", owner: "member" });
    await link(await row({ amount: "25", date: "2026-10-12", type: "income", owner: "owner" }), mine);
    expect(await actuals(SEPTEMBER, "member")).toEqual({ [GROCERIES]: "75.00" });

    const hidden = await row({ amount: "50", date: "2026-09-11", type: "expense", owner: "member", isPrivate: true });
    await link(await row({ amount: "20", date: "2026-10-12", type: "income", owner: "member", isPrivate: true }), hidden);
    expect(await actuals(SEPTEMBER, "member")).toEqual({ [GROCERIES]: "105.00" });
    expect(await actuals(SEPTEMBER, "owner")).toEqual({ [GROCERIES]: "75.00" });
  });

  it.each([["more than the original", { amount: "100.01" }], ["another currency", { currency: "USD" }]])(
    "refuses both outputs when a stored refund has %s", async (_name, change) => {
      await row({ amount: "500", date: "2026-09-10", type: "expense" });
      const original = await row({ amount: "100", date: "2026-09-10", type: "expense" });
      await link(await row({ amount: "25", date: "2026-10-12", type: "income", ...change }), original);
      for (const response of [await report(), await download(await storedExport())]) {
        expect(response.status).toBe(422);
        expect(response.body.error.code).toBe("FINANCIAL_DATA_UNAVAILABLE");
      }
    });

  it.each([
    { change: "link", stale: "200.00", fresh: "150.00" },
    { change: "unlink", stale: "150.00", fresh: "200.00" },
  ])("discards a rendered CSV after an $change, and the retry equals the report", async ({ change, stale, fresh }) => {
    const { original, refund } = await acceptanceRows();
    if (change === "unlink") await link(refund, original);
    const exportId = await storedExport();

    const generate = reportsExportService.generateExportFile.bind(reportsExportService);
    let release!: () => void, markRendered!: (content: string) => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const rendered = new Promise<string>(resolve => { markRendered = resolve; });
    vi.spyOn(reportsExportService, "generateExportFile").mockImplementationOnce(async (...args) => {
      const file = await generate(...args);
      markRendered(file.content);
      await released;
      return file;
    });
    const publication = download(exportId).then(response => response);
    try {
      const content = await Promise.race([rendered,
        publication.then(response => { throw new Error(`Export ended before rendering (${response.status})`); })]);
      expect(csvActuals(content)).toEqual({ [GROCERIES]: stale });
      if (change === "link") await link(refund, original);
      else await db.delete(transactionRefundLinks).where(eq(transactionRefundLinks.refundTransactionId, refund));
    } finally { release(); }

    const refused = await publication;
    expect(refused.status).toBe(409);
    expect(refused.headers["content-disposition"]).toBeUndefined();
    expect(refused.text).not.toContain(stale);

    const retried = await download(exportId).expect(200);
    expect(csvActuals(retried.text)).toEqual({ [GROCERIES]: fresh });
    expect(await reportActuals()).toEqual({ [GROCERIES]: fresh });
    // The refund itself is untouched: only its link moved.
    const [stored] = await db.select({ type: transactions.type, amount: transactions.amount }).from(transactions).where(eq(transactions.id, refund));
    expect(stored).toEqual({ type: "income", amount: "25.00" });
  });
});
