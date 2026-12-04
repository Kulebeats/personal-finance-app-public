import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { parse } from "csv-parse/sync";
import type { ReportsExportItem } from "../shared/reports";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const EXPORT_PATH = "/api/reports/exports";
const BREAKDOWN_PATH = "/api/reports/spending/breakdown";
const RANGE = { start: "2025-10-01", end: "2025-10-31", expenseDay: "2025-10-15" };
const CSV_NAME = `spending_${RANGE.start}_${RANGE.end}.csv`;
const JUNIPER = { label: "Juniper Export Cafe", amount: "60.00" };
const COBALT = { label: "Cobalt Export Books", amount: "40.00" };
const EXPORT: SubmitStep = {
  name: "current-merchant-view", method: "POST", path: EXPORT_PATH, corruptField: "merchantViewIds.0",
};

async function merchantFixture() {
  const household = await createCompletionFixture();
  const accountId = randomUUID();
  const juniperId = randomUUID();
  const cobaltId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      const preferences = await client.query(`UPDATE user_display_settings
        SET report_widget_preferences = '{"hasCompletedWidgetSetup":true}'::jsonb WHERE user_id=$1`, [household.userId]);
      if (preferences.rowCount !== 1) throw new Error("Expected one synthetic report preferences row");
      await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
        VALUES ($1, $2, NULL, 'Export fixture checking', 'checking', 'ZMW', 1000, 900, false)`,
      [accountId, household.householdId]);
      await client.query(`INSERT INTO merchants (id, household_id, name, default_category_id)
        VALUES ($1, $3, $4, $6), ($2, $3, $5, $6)`,
      [juniperId, cobaltId, household.householdId, JUNIPER.label, COBALT.label, household.expenseCategoryId]);
      await client.query(`INSERT INTO transactions
        (household_id, account_id, owner_user_id, category_id, date, currency, type, status, is_pending, is_private, merchant_id, name, amount)
        VALUES ($1, $2, NULL, $3, $4, 'ZMW', 'expense', 'cleared', false, false, $5, $6, $7),
               ($1, $2, NULL, $3, $4, 'ZMW', 'expense', 'cleared', false, false, $8, $9, $10)`,
      [household.householdId, accountId, household.expenseCategoryId, RANGE.expenseDay,
        juniperId, JUNIPER.label, JUNIPER.amount, cobaltId, COBALT.label, COBALT.amount]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  return { household, juniperId, cobaltId };
}

async function observeDownloadResponse(page: Page) {
  return page.evaluateHandle((exportsPath) => {
    const nativeFetch = window.fetch;
    let body: Promise<{ url: string; bytes: number[] } | null> | undefined;
    const restore = () => { window.fetch = nativeFetch; };
    window.fetch = (input, init) => {
      const result = nativeFetch.call(window, input, init);
      const request = input instanceof Request ? input : undefined;
      const method = init?.method ?? request?.method ?? "GET";
      const url = new URL(request?.url ?? String(input), location.href);
      if (method === "GET" && url.origin === location.origin && url.pathname.startsWith(exportsPath + "/") &&
          url.searchParams.get("download") === "true") {
        restore();
        // Read a clone of this signed response. Playwright can lose the network body or refetch it.
        body = result.then(async (response) => ({
          url: response.url,
          bytes: Array.from(new Uint8Array(await response.clone().arrayBuffer())),
        })).catch(() => null);
      }
      return result;
    };
    return {
      async read() {
        const captured = await body;
        if (!captured) throw new Error("Could not observe the original signed merchant download body");
        return captured;
      },
      restore,
    };
  }, EXPORT_PATH);
}

function selectedMerchant(parameters: unknown): string {
  if (parameters && typeof parameters === "object" && "merchantViewIds" in parameters) {
    const ids = parameters.merchantViewIds;
    if (Array.isArray(ids) && ids.length === 1 && typeof ids[0] === "string") return ids[0];
  }
  throw new Error("Expected one saved merchant identity");
}

testWithMutants("exports the filtered Merchants view through the real browser download", { corrupt: [EXPORT] }, async (page) => {
  const { household, juniperId, cobaltId } = await merchantFixture();
  await signInAs(page, household);
  await page.goto("/reports");
  await page.getByRole("button", { name: "Merchants report tab", exact: true }).click();
  await page.getByRole("combobox").filter({ hasText: "This month" }).click();
  await page.getByRole("option", { name: "Custom range", exact: true }).click();

  const dateInputs = page.locator('input[type="date"]');
  await expect(dateInputs).toHaveCount(2);
  await dateInputs.nth(0).fill(RANGE.start);
  const rangeReady = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname === BREAKDOWN_PATH &&
      url.searchParams.get("groupBy") === "merchant" && url.searchParams.get("from") === RANGE.start &&
      url.searchParams.get("to") === RANGE.end;
  });
  await dateInputs.nth(1).fill(RANGE.end);
  expect((await rangeReady).status()).toBe(200);
  await expect(dateInputs.nth(0)).toHaveValue(RANGE.start);
  await expect(dateInputs.nth(1)).toHaveValue(RANGE.end);

  const merchantTable = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Merchant", exact: true }) });
  const merchantRows = merchantTable.locator("tbody tr");
  await expect(merchantRows).toHaveCount(2);
  await expect(merchantRows.nth(0).getByRole("cell", { name: JUNIPER.label, exact: true })).toBeVisible();
  await expect(merchantRows.nth(0).getByRole("cell", { name: "60.0%", exact: true })).toBeVisible();
  await expect(merchantRows.nth(1).getByRole("cell", { name: COBALT.label, exact: true })).toBeVisible();
  await expect(merchantRows.nth(1).getByRole("cell", { name: "40.0%", exact: true })).toBeVisible();
  await page.getByPlaceholder("Filter merchants...").fill("Juniper");
  await expect(merchantRows).toHaveCount(1);
  await expect(merchantRows.getByRole("cell", { name: JUNIPER.label, exact: true })).toBeVisible();
  await expect(merchantRows.getByRole("cell", { name: "100.0%", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Export report options", exact: true }).click();
  const originalDownload = await observeDownloadResponse(page);
  const csvResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname.startsWith(`${EXPORT_PATH}/`) &&
      url.searchParams.get("download") === "true";
  });
  const downloadEvent = page.waitForEvent("download");
  const [createdResponse, served, download, captured] = await Promise.all([
    submitStep(page, { ...EXPORT, corruptWith: (id) => id === juniperId ? cobaltId : undefined },
      () => page.getByRole("menuitem", { name: "Export Current View", exact: true }).click()),
    csvResponse,
    downloadEvent,
  ]).then(async (results) => [...results, await originalDownload.evaluate((observer) => observer.read())] as const)
    .finally(async () => {
      try { await originalDownload.evaluate((observer) => observer.restore()); }
      finally { await originalDownload.dispose(); }
    });
  expect(createdResponse.status()).toBe(200);
  const created = await createdResponse.json() as { success: boolean; data: ReportsExportItem };
  expect(created.success).toBe(true);
  const artifactId = created.data.id;
  expect(artifactId).toMatch(/^[a-f0-9-]{36}$/);
  const downloadPath = `${EXPORT_PATH}/${artifactId}?download=true`;
  const servedUrl = new URL(served.url());
  expect(servedUrl.pathname + servedUrl.search).toBe(downloadPath);
  expect(served.status()).toBe(200);
  expect(served.headers()["content-type"]).toMatch(/^text\/csv\b/);
  expect(served.headers()["content-disposition"]).toBe(`attachment; filename="${CSV_NAME}"`);
  expect(download.suggestedFilename()).toBe(CSV_NAME);
  const bytes = await readFile(await download.path());
  expect(captured.url).toBe(served.url());
  expect(bytes.equals(Buffer.from(captured.bytes)), "downloaded bytes match the original signed response").toBe(true);
  const csvRows = parse<Record<string, string>>(bytes.toString("utf8"), { columns: true });

  const fresh = await page.request.get(`${EXPORT_PATH}/${artifactId}`, { headers: { "Cache-Control": "no-cache" } });
  expect(fresh.status()).toBe(200);
  const metadata = await fresh.json() as { success: boolean; data: ReportsExportItem };
  expect(metadata.success).toBe(true);
  const stored = await withFixtureClient(async (client) => {
    const values = [artifactId, household.householdId, household.userId];
    const exports = await client.query<{ parameters: unknown }>(`SELECT id, household_id, user_id, status, export_type,
      file_format, file_url, record_count, date_range_start::text, date_range_end::text, parameters
      FROM data_exports WHERE id=$1 AND household_id=$2 AND user_id=$3`, values);
    expect(exports.rows).toHaveLength(1);
    const audits = await client.query(`SELECT action, details FROM audit_logs
      WHERE entity_type='data_export' AND entity_id=$1 AND household_id=$2 AND user_id=$3 AND action='PROCESS'`, values);
    return { artifact: exports.rows[0], audits: audits.rows };
  });

  const merchantIds = new Map([[JUNIPER.label, juniperId], [COBALT.label, cobaltId]]);
  await readBack(EXPORT, juniperId, {
    "fresh signed metadata": async () => selectedMerchant(metadata.data.parameters),
    "persisted export": async () => selectedMerchant(stored.artifact.parameters),
    "downloaded CSV": async () => {
      const id = csvRows.length === 1 && merchantIds.get(csvRows[0].label);
      if (!id) throw new Error("Expected one known merchant in the downloaded CSV");
      return id;
    },
  });

  expect(csvRows).toEqual([{ groupBy: "merchant", label: JUNIPER.label, amount: JUNIPER.amount, currency: "ZMW", percent: "100" }]);
  expect(Object.keys(csvRows[0])).toEqual(["groupBy", "label", "amount", "currency", "percent"]);
  expect(metadata.data).toEqual(created.data);
  expect(metadata.data).toMatchObject({ id: artifactId, userId: household.userId, householdId: household.householdId,
    exportType: "spending", fileFormat: "csv", fileUrl: downloadPath, recordCount: 1, status: "completed",
    dateRangeStart: RANGE.start, dateRangeEnd: RANGE.end });
  expect(stored.artifact).toMatchObject({ id: artifactId, household_id: household.householdId, user_id: household.userId,
    status: "completed", export_type: "spending", file_format: "csv", file_url: downloadPath, record_count: 1,
    date_range_start: RANGE.start, date_range_end: RANGE.end, parameters: { reportType: "spending", format: "csv",
      groupBy: "merchant", startDate: RANGE.start, endDate: RANGE.end, scope: "household", limit: 25,
      merchantViewIds: [juniperId], merchantViewPercentBase: "selected" } });
  expect(stored.audits).toEqual([{ action: "PROCESS", details: { exportType: "spending", fileFormat: "csv",
    recordCount: 1, dateRangeStart: RANGE.start, dateRangeEnd: RANGE.end, fileName: CSV_NAME } }]);
});
