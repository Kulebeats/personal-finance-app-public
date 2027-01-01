import { createHash, randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import type { ReceiptDto } from "../shared/receipt-dto";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { carryUploadedFile, drawReceipt, uploadReceipt } from "./utils/receipt-scan";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const SCANNED_TOTAL = "45.50";
const SCAN: SubmitStep = {
  name: "receipt-lifecycle-ocr", method: "POST", path: /^\/api\/receipts\/[0-9a-f-]+\/ocr-results$/, corruptField: "amount",
};

function financialState(householdId: string) {
  return withFixtureClient(async client => ({
    balances: (await client.query("SELECT id, balance::text, currency FROM accounts WHERE household_id = $1 ORDER BY id",
      [householdId])).rows,
    transactions: (await client.query("SELECT id FROM transactions WHERE household_id = $1 ORDER BY id", [householdId])).rows,
    conversions: (await client.query("SELECT receipt_id, transaction_id FROM receipt_conversion_records WHERE household_id = $1",
      [householdId])).rows,
  }));
}

function receiptRows(receiptId: string) {
  return withFixtureClient(async client => (await client.query(`SELECT household_id, uploaded_by, ocr_status, match_status,
    match_attempts, matched_transaction_id, ocr_data->>'amount' AS amount FROM pending_receipts WHERE id = $1`,
  [receiptId])).rows);
}

function lifecycleAudits(receiptId: string) {
  return withFixtureClient(async client => (await client.query(`SELECT action, household_id, user_id, details
    FROM audit_logs WHERE entity_type = 'receipt' AND entity_id = $1
    AND (action IN ('DELETE', 'LINK') OR (action = 'UPDATE' AND details->>'operation' = 'retryMatch')) ORDER BY action`,
  [receiptId])).rows);
}

interface ManifestEntry {
  upload_name: string;
  purpose: string;
  household_id: string;
  sha256: string;
  size: number;
  media_type: string;
  created_by: string | null;
}

function manifestEntries(householdId: string, receiptId: string) {
  return withFixtureClient(async client => (await client.query<ManifestEntry>(`SELECT upload_name, purpose, household_id,
    sha256, size, media_type, created_by FROM storage_objects WHERE starts_with(upload_name, $1) ORDER BY purpose`,
  [`receipts/${householdId}/${receiptId}`])).rows);
}

async function readReceipt(page: Page, path: string, headers: Record<string, string>): Promise<ReceiptDto> {
  const response = await page.request.get(path, { headers });
  expect(response.status()).toBe(200);
  return (await response.json()).data;
}

testWithMutants("an owner scans a receipt, retries matching and deletes the receipt and its files", {
  corrupt: [SCAN], timeoutMs: 240_000,
}, async page => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  const { householdId, userId } = fixture;
  await withFixtureClient(client => client.query(`INSERT INTO accounts
    (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_asset, is_private)
    VALUES ($1, $2, $3, 'Synthetic receipt cash', 'checking', 'ZMW', 500, 500, true, false)`,
  [accountId, householdId, userId]));
  const before = await financialState(householdId);
  expect(before).toEqual({
    balances: [{ id: accountId, balance: "500.00", currency: "ZMW" }], transactions: [], conversions: [],
  });

  await signInAs(page, fixture);
  const headers = { "x-capital-subject": userId, "x-capital-household": householdId };
  const preferences = await page.request.get("/api/settings/user-preferences", { headers });
  expect(preferences.status()).toBe(200);
  expect((await preferences.json()).data.preferences).toMatchObject({
    userId, autoCreateFromReceipt: false, requireOcrReview: true,
  });
  await page.goto("/receipts");
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if ((path.startsWith("/api/receipts/") || /^\/api\/transactions(?:\/|$)/.test(path)) &&
        ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      writes.push(`${request.method()} ${path}`);
    }
  });

  const image = await drawReceipt(page);
  await carryUploadedFile(page, image);
  const receiptId = await uploadReceipt(page, image);
  const path = `/api/receipts/${receiptId}`;
  expect(await readReceipt(page, path, headers)).toMatchObject({
    id: receiptId, ocrStatus: "pending", ocrData: null, matchStatus: "pending", matchedTransactionId: null,
  });

  const details = page.getByRole("dialog", { name: "Receipt Details", exact: true });
  const extracted = details.getByRole("tabpanel", { name: "Extracted Data", exact: true });
  page.setDefaultTimeout(90_000);
  const scan = await submitStep(page, SCAN,
    () => extracted.getByRole("button", { name: "Run OCR Scan", exact: true }).click());
  expect(scan.status()).toBe(200);
  expect(new URL(scan.url()).pathname).toBe(`${path}/ocr-results`);
  await readBack(SCAN, SCANNED_TOTAL, {
    api: async () => responseValue((await readReceipt(page, path, headers)).ocrData?.amount, "scanned amount"),
    database: () => storedValue(`SELECT ocr_data->>'amount' AS value FROM pending_receipts
      WHERE id = $1 AND household_id = $2 AND uploaded_by = $3`, [receiptId, householdId, userId]),
  });
  expect(scan.request().postDataJSON()).toMatchObject({ allowAutomaticMatch: false });
  expect(await scan.json()).toEqual({ success: true, data: { id: receiptId, ocrStored: true, autoMatched: false } });
  await expect(extracted.getByLabel("Total Amount", { exact: true })).toHaveValue(SCANNED_TOTAL);
  const completed = { id: receiptId, ocrStatus: "completed", matchStatus: "pending", matchedTransactionId: null };
  expect(await readReceipt(page, path, headers)).toMatchObject(completed);
  const scanned = { household_id: householdId, uploaded_by: userId, ocr_status: "completed", match_status: "pending",
    match_attempts: 0, matched_transaction_id: null, amount: SCANNED_TOTAL };
  expect(await receiptRows(receiptId)).toEqual([scanned]);
  expect(await lifecycleAudits(receiptId)).toEqual([]);

  const retryPath = `${path}/retry-match`;
  const retry = await submitStep(page, { name: "receipt-retry-match", method: "POST", path: retryPath },
    () => extracted.getByRole("button", { name: "Retry matching", exact: true }).click());
  expect(retry.status()).toBe(200);
  expect(retry.request().headers()).toMatchObject(headers);
  expect(await retry.json()).toEqual({ success: true, data: { matched: false, transactionId: null } });
  const receipt = await readReceipt(page, path, headers);
  expect(receipt).toMatchObject(completed);
  expect(await receiptRows(receiptId)).toEqual([{ ...scanned, match_attempts: 1 }]);
  const retryAudit = { action: "UPDATE", household_id: householdId, user_id: userId, details: {
    operation: "retryMatch",
    oldValue: { matchStatus: "pending", matchAttempts: 0 }, newValue: { matchStatus: "pending", matchAttempts: 1 },
    changes: { matchAttempts: { from: 0, to: 1 } },
  } };
  expect(await lifecycleAudits(receiptId)).toEqual([retryAudit]);
  expect(await financialState(householdId)).toEqual(before);

  const imagePath = `${path}/ocr-image`;
  const thumbnailPath = `${path}/thumbnail`;
  expect(receipt).toMatchObject({ originalFilename: "receipt.png", imageUrl: imagePath, thumbnailUrl: thumbnailPath });
  const manifest = await manifestEntries(householdId, receiptId);
  const fileName = `receipts/${householdId}/${receiptId}`;
  expect(manifest).toMatchObject([
    { purpose: "receipt", upload_name: `${fileName}.png`, media_type: "image/png",
      household_id: householdId, created_by: userId },
    { purpose: "receipt-thumbnail", upload_name: `${fileName}_thumb.jpg`, media_type: "image/jpeg",
      household_id: householdId, created_by: userId },
  ]);
  for (const [mediaPath, stored] of [[imagePath, manifest[0]], [thumbnailPath, manifest[1]]] as const) {
    const response = await page.request.get(mediaPath, { headers });
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toBe(stored.media_type);
    const bytes = await response.body();
    expect(bytes.length).toBe(stored.size);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(stored.sha256);
  }

  await details.getByRole("button", { name: "Delete Receipt", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Receipt?", exact: true });
  const deleted = await submitStep(page, { name: "receipt-delete", method: "DELETE", path },
    () => confirm.getByRole("button", { name: "Delete", exact: true }).click());
  expect(deleted.status()).toBe(200);
  expect(deleted.request().headers()).toMatchObject(headers);
  expect(await deleted.json()).toEqual({ success: true, data: { deleted: true, id: receiptId } });

  await expect(details).toBeHidden();
  await page.reload();
  await expect(page.getByText("No receipts found", { exact: true })).toBeVisible();
  for (const deletedPath of [path, imagePath, thumbnailPath]) {
    const response = await page.request.get(deletedPath, { headers });
    expect(response.status()).toBe(404);
    expect(await response.json()).toMatchObject({ success: false, error: { code: "NOT_FOUND" } });
  }
  expect(await receiptRows(receiptId)).toEqual([]);
  expect(await manifestEntries(householdId, receiptId)).toEqual([]);
  expect(await lifecycleAudits(receiptId)).toEqual([
    { action: "DELETE", household_id: householdId, user_id: userId, details: { oldValue: { filename: "receipt.png" } } },
    retryAudit,
  ]);
  expect(await financialState(householdId)).toEqual(before);
  expect(writes).toEqual(["POST /api/receipts/upload", `POST ${path}/ocr-results`, `POST ${retryPath}`, `DELETE ${path}`]);
});
