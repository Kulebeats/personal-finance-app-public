import { randomUUID } from "node:crypto";
import type { Response } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import type { ReceiptDto } from "../shared/receipt-dto";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedMoney } from "./utils/observe";
import { expectReachable } from "./utils/reachable";
import { carryUploadedFile, drawReceipt, uploadReceipt } from "./utils/receipt-scan";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

// QA-01 / J13: a member photographs a receipt, the browser reads it with the
// real scanner, the member corrects the total, and one expense is saved from
// the corrected form. Tagged @phone, so it also runs on the 375 px phone project
// (R15.1: the journey on phone and desktop).
const SCANNED_TOTAL = "45.50";
const CORRECTED_TOTAL = "54.05";
const RECEIPT_DATE = "2026-11-25";
const SPEND_ACCOUNT = "Synthetic till cash";
const SCAN_TIMEOUT_MS = 90_000;

const CREATE_EXPENSE: SubmitStep = { name: "receipt-expense", method: "POST",
  path: /^\/api\/receipts\/[0-9a-f-]+\/create-transaction$/, corruptField: "amount", bindField: "accountId" };

testWithMutants("a scanned receipt is corrected and saved once as an expense on the chosen account @phone",
  { corrupt: [CREATE_EXPENSE], timeoutMs: 240_000 }, async (page) => {
    const fixture = await createCompletionFixture();
    const { householdId, userId } = fixture;
    const accountId = randomUUID();
    await withFixtureClient(async (client) => {
      for (const [id, name] of [[randomUUID(), "Synthetic other cash"], [accountId, SPEND_ACCOUNT]]) {
        await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
          VALUES ($1, $2, $3, $4, 'checking', 'ZMW', 500, 500, false)`, [id, householdId, userId, name]);
      }
    });
    await signInAs(page, fixture);

    // Upload through the page's own dialog.
    await page.goto("/receipts");
    const image = await drawReceipt(page);
    await carryUploadedFile(page, image);
    const receiptId = await uploadReceipt(page, image);

    // The real scanner reads the picture and the server keeps what it read.
    const details = page.getByRole("dialog", { name: "Receipt Details", exact: true });
    const scanned = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/receipts/${receiptId}/ocr-results`, { timeout: SCAN_TIMEOUT_MS });
    await details.getByRole("button", { name: "Run OCR Scan", exact: true }).click();
    expect((await scanned).status()).toBe(200);
    const total = details.getByLabel("Total Amount", { exact: true });
    await expect(total).toHaveValue(SCANNED_TOTAL);
    await expect(details.getByLabel("Date", { exact: true })).toHaveValue(RECEIPT_DATE);

    // Correct the total and choose the account; the footer saves the form, so a member must be able to reach it.
    await total.fill(CORRECTED_TOTAL);
    await selectRadixOption(page, details.getByRole("combobox", { name: "Account", exact: true }), SPEND_ACCOUNT);
    const create = details.getByRole("button", { name: "Create Transaction", exact: true });
    await expectReachable(create);
    await expectReachable(details.getByRole("button", { name: "Delete Receipt", exact: true }));
    const response = await submitStep(page, CREATE_EXPENSE, () => create.click(), { bound: accountId });
    expect(response.status()).toBe(201);
    const { transactionId } = (await response.json()).data as { transactionId: string };
    await readBack(CREATE_EXPENSE, moneyValue(CORRECTED_TOTAL, "ZMW"), {
      api: async () => {
        const saved = await page.request.get(`/api/transactions/${transactionId}`);
        expect(saved.status()).toBe(200);
        return responseValue((await saved.json()).data.amount, "amount");
      },
      db: () => storedMoney("SELECT amount::text AS amount, currency FROM transactions WHERE id = $1 AND household_id = $2 AND account_id = $3",
        [transactionId, householdId, accountId]),
    });
    await expect(details.getByText("Matched", { exact: true })).toBeVisible();
    await expect(details.getByRole("button", { name: "Create Transaction", exact: true })).toHaveCount(0);

    // One expense, one balance change, one audited link; the scan itself is unchanged.
    const stored = await withFixtureClient(async (client) => ({
      expenses: (await client.query(`SELECT id, type, date::text AS date, source FROM transactions WHERE household_id = $1`, [householdId])).rows,
      balances: (await client.query("SELECT name, balance::text AS balance FROM accounts WHERE household_id = $1 ORDER BY name", [householdId])).rows,
      receipt: (await client.query<{ match_status: string; matched_transaction_id: string; amount: string; confidence: number }>(
        `SELECT match_status, matched_transaction_id, ocr_data->>'amount' AS amount, ocr_confidence::float8 AS confidence
         FROM pending_receipts WHERE id = $1`, [receiptId])).rows,
      links: (await client.query("SELECT user_id FROM audit_logs WHERE entity_type = 'receipt' AND entity_id = $1 AND action = 'LINK'", [receiptId])).rows,
    }));
    expect(stored.expenses).toEqual([{ id: transactionId, type: "expense", date: RECEIPT_DATE, source: "receipt_scan" }]);
    expect(stored.balances).toEqual([
      { name: "Synthetic other cash", balance: "500.00" }, { name: SPEND_ACCOUNT, balance: "445.95" },
    ]);
    expect(stored.receipt).toEqual([expect.objectContaining({
      match_status: "matched", matched_transaction_id: transactionId, amount: SCANNED_TOTAL })]);
    // A percentage, not a fraction: a scan scored above 1 used to be refused outright.
    expect(stored.receipt[0].confidence).toBeGreaterThan(1);
    expect(stored.links).toEqual([{ user_id: userId }]);

    // After a reload the receipt is matched and shows the scanned figure with no invented currency.
    await page.goto("/receipts");
    const card = page.getByRole("button", { name: /^View receipt from .+, 45\.50, uploaded / });
    await expect(card).toHaveCount(1);
    await expect(card.getByText("Matched", { exact: true })).toBeVisible();
  });

const OPT_IN = { autoCreateFromReceipt: true, requireOcrReview: false, ocrConfidenceThreshold: 25 };
const PRINTED_TOTAL = `TOTAL ZMW ${SCANNED_TOTAL}`;

async function openOptedInReceipt(page: Page, accountCurrency: string, printedTotals: readonly string[]) {
  const fixture = await createCompletionFixture();
  const { householdId, userId } = fixture;
  const accountId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO user_preferences
      (user_id, auto_create_from_receipt, require_ocr_review, ocr_confidence_threshold) VALUES ($1, $2, $3, $4)`,
    [userId, OPT_IN.autoCreateFromReceipt, OPT_IN.requireOcrReview, OPT_IN.ocrConfidenceThreshold]);
    await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
      VALUES ($1, $2, $3, $4, 'checking', $5, 500, 500, false)`, [accountId, householdId, userId, SPEND_ACCOUNT, accountCurrency]);
  });
  await signInAs(page, fixture);
  const session = await page.request.get("/api/auth/session");
  expect(session.status()).toBe(200);
  expect((await session.json()).data).toMatchObject({
    state: "ready", subject: { id: userId }, household: { id: householdId },
  });

  const preferences = page.waitForResponse((response) => response.request().method() === "GET" &&
    new URL(response.url()).pathname === "/api/settings/user-preferences");
  await page.goto("/receipts");
  const image = await drawReceipt(page, ["RAVEN MARKET", "25/11/2026", `Bread ${SCANNED_TOTAL}`, ...printedTotals]);
  await carryUploadedFile(page, image);
  const receiptId = await uploadReceipt(page, image);
  const preferenceResponse = await preferences;
  expect(preferenceResponse.status()).toBe(200);
  expect((await preferenceResponse.json()).data.preferences).toMatchObject({ userId, ...OPT_IN });

  const details = page.getByRole("dialog", { name: "Receipt Details", exact: true });
  await expect(details.getByRole("combobox", { name: "Account", exact: true })).toHaveText(`${SPEND_ACCOUNT} (${accountCurrency})`);
  const scanStep: SubmitStep = { name: "receipt-opt-in-scan", method: "POST", path: `/api/receipts/${receiptId}/ocr-results` };
  const createStep: SubmitStep = { name: "receipt-automatic-expense", method: "POST",
    path: `/api/receipts/${receiptId}/create-transaction`, bindField: "accountId" };
  return { householdId, userId, accountId, receiptId, details, scanStep, createStep };
}

async function scanEvidence(response: Response, receiptId: string, printedTotals: readonly string[], allowAutomaticMatch: boolean) {
  expect(response.status()).toBe(200);
  const scan = response.request().postDataJSON() as { rawText: string; confidence: number; amount?: string; currency?: string };
  expect(scan).toMatchObject({ merchantName: "RAVEN MARKET", date: RECEIPT_DATE, allowAutomaticMatch });
  expect(scan.confidence).toBeGreaterThanOrEqual(OPT_IN.ocrConfidenceThreshold);
  const lines = scan.rawText.split(/\r?\n/).map((line) => line.trim().replace(/\s+/g, " "));
  for (const total of printedTotals) expect(lines).toContain(total);
  const result = (await response.json()).data as { canAutoCreate?: boolean; receiptScanId?: string };
  expect(result).toMatchObject({ id: receiptId, ocrStored: true, autoMatched: false });
  return { scan, result };
}

async function readReceipt(page: Page, receiptId: string): Promise<ReceiptDto> {
  const response = await page.request.get(`/api/receipts/${receiptId}`);
  expect(response.status()).toBe(200);
  return (await response.json()).data;
}

async function receiptEffects(householdId: string, receiptId: string) {
  return withFixtureClient(async (client) => ({
    expenses: (await client.query(`SELECT id, type, date::text AS date, source, owner_user_id
      FROM transactions WHERE household_id = $1`, [householdId])).rows,
    balances: (await client.query("SELECT id, balance::text AS balance FROM accounts WHERE household_id = $1", [householdId])).rows,
    receipts: (await client.query(`SELECT ocr_status, match_status, matched_transaction_id,
      ocr_data->>'amount' AS amount, ocr_data->>'explicitReceiptCurrency' AS currency, ocr_confidence::float8 AS confidence,
      ocr_data #>> '{verifiedAutomaticTotal,scanId}' AS scan_id
      FROM pending_receipts WHERE household_id = $1 AND id = $2`, [householdId, receiptId])).rows,
    conversions: (await client.query("SELECT transaction_id FROM receipt_conversion_records WHERE household_id = $1 AND receipt_id = $2",
      [householdId, receiptId])).rows,
    links: (await client.query(`SELECT user_id, details->>'transactionId' AS transaction_id, details->>'method' AS method FROM audit_logs
      WHERE household_id = $1 AND entity_type = 'receipt' AND entity_id = $2 AND action = 'LINK'`, [householdId, receiptId])).rows,
  }));
}

// Automatic amounts must match the saved scan proof. The reviewed expense above owns the accepted amount mutant.
testWithMutants("an opted-in scan posts one expense for the exact same-currency total @phone",
  { timeoutMs: 240_000 }, async (page) => {
    const totals = [PRINTED_TOTAL];
    const { householdId, userId, accountId, receiptId, details, scanStep, createStep } = await openOptedInReceipt(page, "ZMW", totals);
    page.setDefaultTimeout(SCAN_TIMEOUT_MS);
    const scanned = page.waitForResponse((response) => response.request().method() === scanStep.method &&
      new URL(response.url()).pathname === scanStep.path);
    const [{ scan, result }, created] = await Promise.all([
      scanned.then(async (response) => {
        const evidence = await scanEvidence(response, receiptId, totals, true);
        expect(evidence.scan).toMatchObject({ amount: SCANNED_TOTAL, currency: "ZMW" });
        expect(evidence.result).toMatchObject({ canAutoCreate: true, receiptScanId: expect.any(String) });
        return evidence;
      }),
      submitStep(page, createStep, () => details.getByRole("button", { name: "Run OCR Scan", exact: true }).click(), { bound: accountId }),
    ]);
    expect(created.status()).toBe(201);
    expect(created.request().postDataJSON()).toMatchObject({ accountId, receiptAction: "automatic", receiptCurrency: "ZMW",
      receiptScanId: result.receiptScanId, amount: SCANNED_TOTAL, date: RECEIPT_DATE });
    const { transactionId } = (await created.json()).data as { transactionId: string };
    await readBack(createStep, moneyValue(SCANNED_TOTAL, "ZMW"), {
      api: async () => {
        const saved = await page.request.get(`/api/transactions/${transactionId}`);
        expect(saved.status()).toBe(200);
        const { data } = await saved.json();
        expect(data).toMatchObject({ id: transactionId, accountId, type: "expense", date: RECEIPT_DATE });
        return responseValue(data.amount, "amount");
      },
      db: () => storedMoney("SELECT amount::text AS amount, currency FROM transactions WHERE id = $1 AND household_id = $2 AND account_id = $3",
        [transactionId, householdId, accountId]),
    });
    await expect(details.getByText("Matched", { exact: true })).toBeVisible();
    await expect(details.getByRole("button", { name: "Create Transaction", exact: true })).toHaveCount(0);
    expect(await readReceipt(page, receiptId)).toMatchObject({ id: receiptId, ocrStatus: "completed", matchStatus: "matched",
      matchedTransactionId: transactionId, ocrData: { amount: SCANNED_TOTAL, currency: "ZMW", date: RECEIPT_DATE } });
    expect(await receiptEffects(householdId, receiptId)).toEqual({
      expenses: [{ id: transactionId, type: "expense", date: RECEIPT_DATE, source: "receipt_scan", owner_user_id: userId }],
      balances: [{ id: accountId, balance: "454.50" }],
      receipts: [{ ocr_status: "completed", match_status: "matched", matched_transaction_id: transactionId,
        amount: SCANNED_TOTAL, currency: "ZMW", confidence: scan.confidence, scan_id: result.receiptScanId }],
      conversions: [{ transaction_id: transactionId }],
      links: [{ user_id: userId, transaction_id: transactionId, method: "create" }],
    });
  });

for (const { reason, accountCurrency, totals, amount, currency, guidance } of [
  { reason: "the printed totals conflict", accountCurrency: "ZMW", totals: [PRINTED_TOTAL, `TOTAL ZMW ${CORRECTED_TOTAL}`],
    amount: undefined, currency: undefined, guidance: "Receipt currency unknown. Verify that the receipt total is in ZMW before creating a transaction." },
  { reason: "the account currency differs", accountCurrency: "USD", totals: [PRINTED_TOTAL],
    amount: SCANNED_TOTAL, currency: "ZMW", guidance: "Receipt currency ZMW. Select a ZMW account to create a transaction from this receipt." },
]) {
  testWithMutants(`an opted-in scan waits for review when ${reason} @phone`, { timeoutMs: 240_000 }, async (page) => {
    const { householdId, accountId, receiptId, details, scanStep, createStep } = await openOptedInReceipt(page, accountCurrency, totals);
    const postingRequests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && (path === createStep.path || path === `/api/receipts/${receiptId}/match`)) {
        postingRequests.push(path);
      }
    });
    page.setDefaultTimeout(SCAN_TIMEOUT_MS);
    const response = await submitStep(page, scanStep, () => details.getByRole("button", { name: "Run OCR Scan", exact: true }).click());
    const { scan, result } = await scanEvidence(response, receiptId, totals, false);
    expect(scan.amount).toBe(amount);
    expect(scan.currency).toBe(currency);
    expect(result.canAutoCreate).toBeUndefined();
    expect(result.receiptScanId).toBeUndefined();

    await expect(details.getByText("OCR Scanned", { exact: true })).toBeVisible();
    await expect(details.getByText(guidance, { exact: true })).toBeVisible();
    const total = details.getByLabel("Total Amount", { exact: true });
    await expect(total).toHaveValue(amount ?? "");
    const create = details.getByRole("button", { name: "Create Transaction", exact: true });
    if (currency) {
      await expect(create).toBeDisabled();
    } else {
      await expect(total).toBeEditable();
      await expect(create).toBeEnabled();
    }

    const saved = await readReceipt(page, receiptId);
    expect(saved).toMatchObject({ id: receiptId, ocrStatus: "completed", matchStatus: "pending", matchedTransactionId: null,
      ocrData: { date: RECEIPT_DATE } });
    expect(saved.ocrData?.amount).toBe(amount);
    expect(saved.ocrData?.currency).toBe(currency);
    expect(await receiptEffects(householdId, receiptId)).toEqual({
      expenses: [], balances: [{ id: accountId, balance: "500.00" }],
      receipts: [{ ocr_status: "completed", match_status: "pending", matched_transaction_id: null,
        amount: amount ?? null, currency: currency ?? null, confidence: scan.confidence, scan_id: null }],
      conversions: [], links: [],
    });
    expect(postingRequests).toEqual([]);
  });
}
