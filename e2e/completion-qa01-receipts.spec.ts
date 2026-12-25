import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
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
