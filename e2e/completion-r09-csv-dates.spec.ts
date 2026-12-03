import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { TEMPLATE_COLUMNS } from "../shared/import-template";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { test, expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedMoney } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

// Use the guarded completion profile and line reporter for the signed session.
test.use({ trace: "off", screenshot: "off", video: "off" });

const ACCOUNT = "Synthetic CSV date account";
const CURRENCY = "ZMW";
const OPENING_BALANCE = "100.00";
const POSTED_BALANCE = "108.22";
const IMPOSSIBLE = "02/30/2024";
const VALID_FILE = "corrected-dates.csv";
const RETIRED_FILE = "earlier-dates.csv";
const RETIRED_DAY = "2023-11-09";
const CALENDAR_ERROR = "Invalid date: the calendar day does not exist";
const ACCOUNT_IMPORT: SubmitStep = {
  name: "r09-account-csv-import", method: "POST", path: /^\/api\/accounts\/[0-9a-f-]+\/transactions\/import$/,
  corruptField: "transactions.1.amount",
};
const EXECUTE: SubmitStep = {
  name: "r09-global-csv-import", method: "POST", path: "/api/import/execute", bindField: "targetAccountId",
  corruptField: "rows.1.Amount",
};
const ROWS = [
  { name: "Calendar bakery", accountLedgerName: "Calendar Bakery", raw: "01/02/2024",
    date: "2024-01-02", type: "expense", amount: "12.34", delta: "-12.34" },
  { name: "Calendar refund", accountLedgerName: "Calendar Refund", raw: "2024-02-29T23:30:00-07:00",
    date: "2024-02-29", type: "income", amount: "20.56", delta: "20.56" },
] as const;

function csv(kind: "account" | "global", corrected: boolean) {
  const dates = [ROWS[0].raw, corrected ? ROWS[1].raw : IMPOSSIBLE];
  const header = kind === "account"
    ? "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags"
    : TEMPLATE_COLUMNS.map(column => column.header).join(",");
  const body = ROWS.map((row, index) => {
    const day = dates[index];
    return kind === "account"
      ? [day, row.name, "", "", "", day, row.delta, ""].join(",")
      : [day, row.name, row.delta, "", "", "", "", CURRENCY, "", ""].join(",");
  });
  return { name: corrected ? VALID_FILE : "impossible-dates.csv", mimeType: "text/csv", buffer: Buffer.from([header, ...body].join("\n")) };
}

async function signedAccount(page: Page) {
  const fixture = await createCompletionFixture().catch(() => {
    throw new Error("Synthetic R09 browser fixture setup failed");
  });
  const accountId = randomUUID();
  await withFixtureClient(client => client.query(
    "INSERT INTO accounts (id, household_id, name, type, balance, currency, is_asset) VALUES ($1, $2, $3, 'checking', $4, $5, true)",
    [accountId, fixture.householdId, ACCOUNT, OPENING_BALANCE, CURRENCY]));
  await signInAs(page, fixture).catch(() => {
    throw new Error("Synthetic R09 browser sign-in failed");
  });
  return { accountId, householdId: fixture.householdId };
}

function postedIncome<T extends { name: string }>(rows: readonly T[], expectedName: string): T {
  const matches = rows.filter(row => row.name === expectedName);
  if (matches.length !== 1) throw new Error(`expected one imported ${expectedName}, found ${matches.length}`);
  return matches[0];
}

async function expectFinancialState(page: Page, target: Awaited<ReturnType<typeof signedAccount>>, importStep?: SubmitStep) {
  const { accountId, householdId } = target;
  const list = await page.request.get(`/api/transactions?accountId=${accountId}`, { maxRedirects: 0 }).catch(() => {
    throw new Error("Signed R09 transaction readback request failed");
  });
  expect(list.status()).toBe(200);
  const { data } = await list.json() as { data: Array<{ id: string; date: string; name: string; notes: string; type: string; amount: unknown }> };
  const { rows } = await withFixtureClient(client => client.query<{ name: string; amount: string; currency: string }>(
    `SELECT id, name, date::text AS date, type, notes, amount::text AS amount, currency, source,
      posted_balance_delta::text AS delta, posting_mode, deleted_at
      FROM transactions WHERE household_id = $1 AND account_id = $2 ORDER BY date, id`, [householdId, accountId]));

  // Account imports use the ordinary transaction writer, which cleans merchant names.
  // The wizard preserves the mapped transaction name.
  const ledgerName = (row: typeof ROWS[number]) =>
    importStep === ACCOUNT_IMPORT ? row.accountLedgerName : row.name;

  // Use the same signed read-back and scoped SQL rows for the mutant and the full normal assertions.
  if (importStep) {
    await readBack(importStep, moneyValue(ROWS[1].amount, CURRENCY), {
      api: async () => responseValue(postedIncome(data, ledgerName(ROWS[1])).amount, "imported income amount"),
      db: async () => {
        const income = postedIncome(rows, ledgerName(ROWS[1]));
        return moneyValue(income.amount, income.currency);
      },
    });
  }
  const expected = importStep ? ROWS : [];
  const observed = [...data].sort((left, right) => left.date.localeCompare(right.date));
  expect(observed).toHaveLength(expected.length);
  for (const [index, row] of expected.entries()) {
    expect(observed[index]).toMatchObject({ name: ledgerName(row), date: row.date, type: row.type, notes: row.raw });
    expect(responseValue(observed[index].amount, "transaction amount")).toBe(moneyValue(row.amount, CURRENCY));
  }
  expect(rows).toEqual(expected.map((row, index) => ({
    id: observed[index].id, name: ledgerName(row), date: row.date, type: row.type, notes: row.raw, amount: row.amount,
    currency: CURRENCY, source: "csv_import", delta: row.delta, posting_mode: "posted", deleted_at: null,
  })));
  const balance = moneyValue(importStep ? POSTED_BALANCE : OPENING_BALANCE, CURRENCY);
  const account = await page.request.get(`/api/accounts/${accountId}`, { maxRedirects: 0 }).catch(() => {
    throw new Error("Signed R09 account readback request failed");
  });
  expect(account.status()).toBe(200);
  const { data: read } = await account.json() as { data: { id: string; balance: unknown; currency?: unknown } };
  expect(read.id).toBe(accountId);
  const observedBalance = typeof read.balance === "string" && typeof read.currency === "string"
    ? moneyValue(read.balance, read.currency) : responseValue(read.balance, "balance");
  expect(observedBalance).toBe(balance);
  expect(await storedMoney("SELECT balance::text AS amount, currency FROM accounts WHERE household_id = $1 AND id = $2",
    [householdId, accountId])).toBe(balance);
}

function observePosts(page: Page, path: string) {
  let count = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === path) count++;
  });
  return () => count;
}

async function postResponse(page: Page, path: string, trigger: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === path,
      { timeout: 15_000 }),
    Promise.resolve().then(trigger),
  ]);
  return response;
}

async function holdAccountFileReads(page: Page) {
  return page.evaluateHandle(names => {
    const nativeRead = FileReader.prototype.readAsText;
    const held = new Map<string, () => void>();
    const completed = new Set<string>();
    FileReader.prototype.readAsText = function (this: FileReader, blob, encoding) {
      if (!(blob instanceof File) || !names.includes(blob.name)) return nativeRead.call(this, blob, encoding);
      held.set(blob.name, () => {
        // Run the native read on the original file and let the app receive its real load event.
        this.addEventListener("loadend", () => {
          requestAnimationFrame(() => requestAnimationFrame(() => completed.add(blob.name)));
        }, { once: true });
        nativeRead.call(this, blob, encoding);
      });
    };
    return {
      pending(name: string) { return held.has(name); },
      completed(name: string) { return completed.has(name); },
      release(name: string) {
        const start = held.get(name);
        if (!start) throw new Error(`No pending file read for ${name}`);
        held.delete(name);
        start();
      },
      restore() {
        FileReader.prototype.readAsText = nativeRead;
        for (const start of held.values()) start();
        held.clear();
      },
    };
  }, [RETIRED_FILE, VALID_FILE]);
}

async function holdWizardPreviews(page: Page, accountId: string) {
  return page.evaluateHandle(async id => {
    // Use the module already loaded by the Vite completion client so this observes its real query cache.
    const queryModule = performance.getEntriesByType("resource").map(entry => new URL(entry.name)).find(url =>
      url.origin === location.origin && /\/@tanstack_react-query\.js$/.test(url.pathname));
    if (!queryModule) throw new Error("The completion client did not load the React Query module");
    const { QueryCache } = await import(queryModule.href) as typeof import("@tanstack/react-query");
    const nativeNotify = QueryCache.prototype.notify;
    const decoded = new Map<string, unknown>();
    const observersAfterSuccess = new Map<string, number>();
    QueryCache.prototype.notify = function (event) {
      nativeNotify.call(this, event);
      const [kind, , target, , format] = event.query.queryKey;
      if (kind === "import-preview" && target === id && typeof format === "string" && decoded.has(format) &&
        event.type === "updated" && event.action.type === "success" && event.action.data === decoded.get(format)) {
        observersAfterSuccess.set(format, event.query.getObserversCount());
      }
    };
    const nativeFetch = window.fetch;
    const formats = new Set(["DD/MM/YYYY", "MM/DD/YYYY"]);
    const held = new Map<string, () => void>();
    window.fetch = async (input, init) => {
      const response = await nativeFetch.call(window, input, init);
      if (init?.method !== "POST" || typeof init.body !== "string") return response;
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.origin !== location.origin || url.pathname !== "/api/import/preview") return response;
      const { targetAccountId, dateFormat } = JSON.parse(init.body);
      if (targetAccountId === id && formats.delete(dateFormat)) {
        // The protected route has already fetched this response. Only delivery to the app waits.
        const readJson = response.json.bind(response);
        response.json = async () => {
          const body = await readJson();
          decoded.set(dateFormat, body);
          return body;
        };
        await new Promise<void>(resolve => held.set(dateFormat, resolve));
      }
      return response;
    };
    return {
      pending(format: string) { return held.has(format); },
      settledObservers(format: string) { return observersAfterSuccess.get(format); },
      release(format: string) {
        const deliver = held.get(format);
        if (!deliver) throw new Error(`No held preview response for ${format}`);
        held.delete(format);
        deliver();
      },
      restore() {
        QueryCache.prototype.notify = nativeNotify;
        window.fetch = nativeFetch;
        formats.clear(); // A native fetch still in flight will pass through on arrival.
        for (const deliver of held.values()) deliver();
        held.clear();
      },
    };
  }, accountId);
}

testWithMutants("R09: Account Detail blocks an impossible later date and posts the changed format", { corrupt: [ACCOUNT_IMPORT] }, async page => {
  const target = await signedAccount(page);
  const path = `/api/accounts/${target.accountId}/transactions/import`;
  const posted = observePosts(page, path);
  await page.goto(`/accounts/${target.accountId}`);
  await expect(page.getByRole("heading", { name: ACCOUNT, exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("menuitem", { name: "Import transactions", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import Transactions", exact: true });
  const format = dialog.getByLabel("CSV date format");
  const file = dialog.locator("input[type=file]");
  const adjustBalance = dialog.getByRole("switch", { name: "Adjust account's balance" });
  await adjustBalance.click();
  await expect(adjustBalance).toBeChecked();
  await format.selectOption("MM/DD/YYYY");
  await file.setInputFiles(csv("account", false));
  await expect(dialog.getByText(`Row 3, date "${IMPOSSIBLE}": ${CALENDAR_ERROR}`, { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add 0 transactions" })).toBeDisabled();
  await expectFinancialState(page, target);
  expect(posted()).toBe(0);

  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  const corrected = csv("account", true);
  const earlier = { ...corrected, name: RETIRED_FILE, buffer: Buffer.from(corrected.buffer.toString().replaceAll(ROWS[0].raw, RETIRED_DAY)) };
  const heldReads = await holdAccountFileReads(page);
  try {
    await file.setInputFiles(earlier);
    await expect.poll(() => heldReads.evaluate((reads, name) => reads.pending(name), RETIRED_FILE), { timeout: 6_000 }).toBe(true);
    await expect(dialog.getByRole("button", { name: "Add 0 transactions" })).toBeDisabled();

    // The input is replaced by a Remove button while a file is selected, including while it reads.
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await file.setInputFiles(corrected);
    await expect.poll(() => heldReads.evaluate((reads, name) => reads.pending(name), VALID_FILE), { timeout: 6_000 }).toBe(true);
    await expect(dialog.getByRole("button", { name: "Add 0 transactions" })).toBeDisabled();
    await format.selectOption("DD/MM/YYYY");
    await heldReads.evaluate((reads, name) => reads.release(name), VALID_FILE);
    await expect.poll(() => heldReads.evaluate((reads, name) => reads.completed(name), VALID_FILE), { timeout: 6_000 }).toBe(true);
    await expect(dialog.getByRole("cell", { name: "2024-02-01", exact: true })).toBeVisible();

    await format.selectOption("MM/DD/YYYY");
    await heldReads.evaluate((reads, name) => reads.release(name), RETIRED_FILE);
    await expect.poll(() => heldReads.evaluate((reads, name) => reads.completed(name), RETIRED_FILE), { timeout: 6_000 }).toBe(true);
    await expect(dialog.getByText(VALID_FILE, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("cell", { name: RETIRED_DAY, exact: true })).toHaveCount(0);
    await expectFinancialState(page, target);
    expect(posted()).toBe(0);
  } finally {
    try { await heldReads.evaluate(reads => reads.restore()); }
    finally { await heldReads.dispose(); }
  }
  for (const row of ROWS) await expect(dialog.getByRole("cell", { name: row.date, exact: true })).toBeVisible();
  await expect(dialog.getByRole("cell", { name: "2024-02-01", exact: true })).toHaveCount(0);
  await expect(adjustBalance).toBeChecked();
  const result = await submitStep(page, { ...ACCOUNT_IMPORT, path },
    () => dialog.getByRole("button", { name: "Add 2 transactions" }).click());
  expect(result.status()).toBe(200);
  await expect(dialog).toBeHidden();
  await expectFinancialState(page, target, ACCOUNT_IMPORT);
  expect(result.request().postDataJSON()).toEqual({ adjustBalance: true, possibleDuplicateDecisions: [],
    transactions: ROWS.map(row => ({ date: row.date, merchant: row.name, notes: row.raw, amount: row.delta })) });
  expect(await result.json()).toMatchObject({ success: true, data: { imported: 2, skipped: 0 } });
  expect(posted()).toBe(1);
});

async function toReview(dialog: Locator) {
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Assign CSV categories to CopperCoin categories" })).toBeVisible();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Review and Import" })).toBeVisible();
}

testWithMutants("R09: the wizard blocks an impossible later date and posts the reviewed format and raw Notes alias", { corrupt: [EXECUTE] }, async page => {
  const target = await signedAccount(page);
  const posted = observePosts(page, "/api/import/execute");
  await page.goto("/transactions");
  await expect(page.getByRole("heading", { name: "Transactions", level: 1 })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import transactions", exact: true });
  const format = dialog.getByLabel("CSV date format");
  const upload = async (corrected: boolean) => {
    const parsed = await postResponse(page, "/api/import/parse",
      () => dialog.locator("input[type=file]").setInputFiles(csv("global", corrected)));
    expect(parsed.status()).toBe(200);
    await expect(dialog.getByRole("heading", { name: /assign the columns in your file/i })).toBeVisible();
  };
  await upload(false);
  await format.selectOption("MM/DD/YYYY");
  await toReview(dialog);
  await dialog.getByRole("combobox").filter({ hasText: "Select an account..." }).click();
  const invalid = await postResponse(page, "/api/import/preview",
    () => page.getByRole("option", { name: `${ACCOUNT} (checking)`, exact: true }).click());
  expect(invalid.status()).toBe(200);
  expect(await invalid.json()).toMatchObject({ dateFormat: "MM/DD/YYYY", rows: [{ ordinal: 1, date: ROWS[0].date }],
    errors: [{ rowIndex: 2, field: "date", value: IMPOSSIBLE, reason: CALENDAR_ERROR }], counts: { new: 1, failed: 1 } });
  await expect(dialog.getByRole("row").filter({ hasText: IMPOSSIBLE })).toContainText(CALENDAR_ERROR);
  await expect(dialog.getByTestId("import-preview-counts")).toContainText("1 with errors");
  const submit = dialog.getByRole("button", { name: "Import Transactions", exact: true });
  await expect(submit).toBeDisabled();
  await expectFinancialState(page, target);
  expect(posted()).toBe(0);

  const back = dialog.getByRole("button", { name: "Back", exact: true });
  await back.click();
  await back.click();
  await back.click();
  await upload(true);
  const notesMapping = dialog.locator("div.grid.items-center").filter({
    has: page.locator("div.font-medium").filter({ hasText: /^Notes$/ }),
  }).getByRole("combobox");
  await notesMapping.click();
  await page.getByRole("option", { name: "Date", exact: true }).click();
  const heldPreviews = await holdWizardPreviews(page, target.accountId);
  const checking = dialog.getByRole("status").filter({ hasText: "Checking for duplicates" });
  let preview: Awaited<ReturnType<typeof postResponse>>;
  try {
    await format.selectOption("DD/MM/YYYY");
    const dmy = await postResponse(page, "/api/import/preview", () => toReview(dialog));
    expect(dmy.status()).toBe(200);
    expect(await dmy.json()).toMatchObject({ dateFormat: "DD/MM/YYYY", rows: [
      { ordinal: 1, date: "2024-02-01", notes: ROWS[0].raw },
      { ordinal: 2, date: ROWS[1].date, notes: ROWS[1].raw },
    ] });
    await expect.poll(() => heldPreviews.evaluate(gate => gate.pending("DD/MM/YYYY")), { timeout: 6_000 }).toBe(true);
    await expect(dialog.getByRole("cell", { name: "2024-02-01", exact: true })).toBeVisible();
    await expect(checking).toBeVisible();
    await expect(submit).toBeDisabled();

    await back.click();
    await back.click();
    await format.selectOption("MM/DD/YYYY");
    preview = await postResponse(page, "/api/import/preview", () => toReview(dialog));
    await expect.poll(() => heldPreviews.evaluate(gate => gate.pending("MM/DD/YYYY")), { timeout: 6_000 }).toBe(true);
    await heldPreviews.evaluate(gate => gate.release("DD/MM/YYYY"));
    // The old Response was decoded and accepted by its own query, which lost its Review observer.
    await expect.poll(() => heldPreviews.evaluate(gate => gate.settledObservers("DD/MM/YYYY")), { timeout: 6_000 }).toBe(0);
    expect(await heldPreviews.evaluate(gate => gate.pending("MM/DD/YYYY"))).toBe(true);
    await expectFinancialState(page, target);
    expect(posted()).toBe(0);
    await expect(checking).toBeVisible();
    await expect(dialog.getByTestId("import-preview-counts")).toHaveCount(0);
    await expect(submit).toBeDisabled();
    await expect(dialog.getByRole("cell", { name: "2024-02-01", exact: true })).toHaveCount(0);

    await heldPreviews.evaluate(gate => gate.release("MM/DD/YYYY"));
    await expect(dialog.getByTestId("import-preview-counts")).toContainText("2 new");
    await expect(submit).toBeEnabled();
  } finally {
    try { await heldPreviews.evaluate(gate => gate.restore()); }
    finally { await heldPreviews.dispose(); }
  }
  expect(preview.status()).toBe(200);
  await expect(dialog.getByText(/^CSV date format: MM\/DD\/YYYY/)).toBeVisible();
  for (const row of ROWS) await expect(dialog.getByRole("cell", { name: row.date, exact: true })).toBeVisible();
  await expect(dialog.getByRole("cell", { name: "2024-02-01", exact: true })).toHaveCount(0);
  const submitted = { targetAccountId: target.accountId, strategy: "prioritize_coppercoin", dateFormat: "MM/DD/YYYY",
    mapping: { date: "Date", notes: "Date", amount: "Amount", merchant: "Description" },
    rows: ROWS.map(row => ({ Date: row.raw, Description: row.name, Amount: row.delta, Currency: CURRENCY })) };
  expect(preview.request().postDataJSON()).toMatchObject(submitted);
  expect(await preview.json()).toMatchObject({ dateFormat: "MM/DD/YYYY", accountCurrency: CURRENCY, errors: [],
    rows: ROWS.map((row, index) => ({ ordinal: index + 1, date: row.date, notes: row.raw })), counts: { new: 2, failed: 0 } });
  const result = await submitStep(page, EXECUTE, () => submit.click(), { bound: target.accountId });
  expect(result.status()).toBe(200);
  await expect(dialog.getByRole("heading", { name: "Import Successful!" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expectFinancialState(page, target, EXECUTE);
  expect(result.request().postDataJSON()).toMatchObject({ ...submitted, previewCurrency: CURRENCY, fileName: VALID_FILE,
    skipRowOrdinals: [], reviewedRemovals: [], postRows: [], skipRows: [] });
  expect(await result.json()).toMatchObject({ imported: 2, errors: [] });
  expect(posted()).toBe(1);
});
