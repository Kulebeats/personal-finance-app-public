import { randomUUID } from "node:crypto";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import type { ReceiptDto } from "../shared/receipt-dto";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { carryUploadedFile, drawReceipt, uploadReceipt } from "./utils/receipt-scan";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const MATCH: SubmitStep = {
  name: "receipt-match", method: "POST", path: /^\/api\/receipts\/[0-9a-f-]+\/match$/, corruptField: "transactionId",
};

async function seedPurchases(fixture: CompletionFixture) {
  const accountId = randomUUID();
  const chosen = randomUUID(), alternative = randomUUID();
  // Without OCR, the match tab searches around today. Yesterday fits its range in every test timezone.
  const date = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await withFixtureClient(async client => {
    await client.query(`INSERT INTO accounts
      (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_asset, is_private)
      VALUES ($1, $2, $3, 'Synthetic receipt cash', 'checking', 'ZMW', 500, 409, true, false)`,
    [accountId, fixture.householdId, fixture.userId]);
    await client.query(`INSERT INTO transactions
      (id, household_id, account_id, owner_user_id, category_id, date, currency, type, status, is_private, name, amount,
       posted_balance_delta, posted_account_is_asset, posting_mode)
      VALUES ($1, $3, $4, $5, $6, $7, 'ZMW', 'expense', 'cleared', false, 'Harbour groceries', 45.50, -45.50, true, 'posted'),
             ($2, $3, $4, $5, $6, $7, 'ZMW', 'expense', 'cleared', false, 'Riverside groceries', 45.50, -45.50, true, 'posted')`,
    [chosen, alternative, fixture.householdId, accountId, fixture.userId, fixture.expenseCategoryId, date]);
  });
  return { accountId, chosen, alternative };
}

function financialState(householdId: string) {
  return withFixtureClient(async client => ({
    accounts: (await client.query(`SELECT id, initial_balance::text, balance::text, currency
      FROM accounts WHERE household_id = $1 ORDER BY id`, [householdId])).rows,
    ledger: (await client.query(`SELECT id, account_id, type, name, amount::text, currency, date::text, posting_mode,
      posted_balance_delta::text, source, deleted_at FROM transactions WHERE household_id = $1 ORDER BY id`, [householdId])).rows,
    conversions: (await client.query(`SELECT receipt_id, transaction_id FROM receipt_conversion_records
      WHERE household_id = $1 ORDER BY receipt_id`, [householdId])).rows,
  }));
}

async function readReceipt(page: Page, fixture: CompletionFixture, receiptId: string): Promise<ReceiptDto> {
  const response = await page.request.get(`/api/receipts/${receiptId}`, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(response.status()).toBe(200);
  return (await response.json()).data;
}

testWithMutants("an owner links an uploaded receipt to a chosen existing purchase and reads it back after reload", {
  corrupt: [MATCH],
}, async page => {
  const fixture = await createCompletionFixture();
  const { accountId, chosen, alternative } = await seedPurchases(fixture);
  const before = await financialState(fixture.householdId);
  expect(before.accounts).toEqual([{ id: accountId, initial_balance: "500.00", balance: "409.00", currency: "ZMW" }]);
  expect(before.ledger.map(row => row.id).sort()).toEqual([chosen, alternative].sort());
  expect(before.conversions).toEqual([]);

  await signInAs(page, fixture);
  await page.goto("/receipts");
  const receiptPosts: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.startsWith("/api/receipts/")) receiptPosts.push(path);
  });
  const image = await drawReceipt(page, ["HARBOUR GROCERIES", "TOTAL ZMW 45.50"]);
  await carryUploadedFile(page, image);
  const receiptId = await uploadReceipt(page, image);
  const unlinked = { id: receiptId, ocrStatus: "pending", ocrData: null, matchStatus: "pending", matchedTransactionId: null };
  expect(await readReceipt(page, fixture, receiptId)).toMatchObject(unlinked);

  const details = page.getByRole("dialog", { name: "Receipt Details", exact: true });
  await details.getByRole("tab", { name: "Match Transaction", exact: true }).click();
  const tab = details.getByRole("tabpanel", { name: "Match Transaction", exact: true });
  const original = tab.getByRole("button", { name: /^Harbour groceries,/ });
  const otherPurchase = tab.getByRole("button", { name: /^Riverside groceries,/ });
  await expect(original).toBeEnabled();
  await expect(otherPurchase).toBeEnabled();
  await original.click();
  await expect(original).toHaveAttribute("aria-pressed", "true");
  const response = await submitStep(page, { ...MATCH, corruptWith: id => id === chosen ? alternative : undefined },
    () => tab.getByRole("button", { name: "Match to Selected Transaction", exact: true }).click());
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).pathname).toBe(`/api/receipts/${receiptId}/match`);
  expect(response.request().headers()["x-capital-subject"]).toBe(fixture.userId);
  expect(response.request().headers()["x-capital-household"]).toBe(fixture.householdId);
  const readStoredLink = () => storedValue(`SELECT matched_transaction_id::text AS value FROM pending_receipts
    WHERE id = $1 AND household_id = $2 AND uploaded_by = $3`, [receiptId, fixture.householdId, fixture.userId]);
  await readBack(MATCH, chosen, {
    api: async () => responseValue((await readReceipt(page, fixture, receiptId)).matchedTransactionId, "matchedTransactionId"),
    database: readStoredLink,
  });
  expect((await response.json()).data).toEqual({ matched: true, receiptId, transactionId: chosen });

  await expect(details).toBeHidden();
  await page.reload();
  const card = page.getByRole("button", { name: /^View receipt from Unknown Merchant, uploaded / });
  await expect(card).toHaveCount(1);
  await expect(card.getByText("Matched", { exact: true })).toBeVisible();
  expect(await readReceipt(page, fixture, receiptId)).toMatchObject({ ...unlinked, matchStatus: "matched", matchedTransactionId: chosen });
  expect(await readStoredLink()).toBe(chosen);
  expect(await financialState(fixture.householdId)).toEqual(before);
  const { rows: links } = await withFixtureClient(client => client.query(`SELECT household_id, user_id, details
    FROM audit_logs WHERE entity_type = 'receipt' AND entity_id = $1 AND action = 'LINK'`, [receiptId]));
  expect(links).toEqual([{ household_id: fixture.householdId, user_id: fixture.userId, details: { transactionId: chosen } }]);
  expect(receiptPosts).toEqual(["/api/receipts/upload", `/api/receipts/${receiptId}/match`]);
});
