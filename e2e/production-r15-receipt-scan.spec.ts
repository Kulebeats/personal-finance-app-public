/**
 * R15.1 / OPS-004 on the production-mode profile: the built client scans a
 * receipt under the deployed Content-Security-Policy.
 *
 * The scanner is a worker, a WASM core and a language file. The defaults come
 * from a CDN through a blob: worker, which the policy blocks, and only a page
 * served with the policy can show that the self-hosted copies work. The policy
 * is asserted on the page and on the worker's own script, because a worker
 * obeys the policy its script was served with.
 */
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { expect, test } from "./protected-test";
import { expectNoCspViolations, recordCspViolations } from "./utils/csp";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { contextFrom, expectProductionProfile } from "./utils/production-profile";
import { carryUploadedFile, drawReceipt, uploadReceipt } from "./utils/receipt-scan";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const SCAN_TIMEOUT_MS = 90_000;
const SCANNED_TOTAL = "45.50";
const WORKER_PATH = "/ocr/worker.min.js";
const SCAN: SubmitStep = { name: "receipt-scan", method: "POST", path: /^\/api\/receipts\/[0-9a-f-]+\/ocr-results$/, corruptField: "amount" };

test.beforeEach(async ({ request }) => {
  await expectProductionProfile(request);
});

testWithMutants("a receipt is scanned in the browser under the deployed security policy", {
  corrupt: [SCAN], timeoutMs: 240_000,
}, async (_page, _request, browser) => {
  const fixture = await createCompletionFixture();
  const context = await contextFrom(browser, 99);
  try {
    await recordCspViolations(context);
    const page = await context.newPage();
    await signInAs(page, fixture);
    const opened = await page.goto("/receipts");
    const image = await drawReceipt(page);
    await carryUploadedFile(page, image);
    const receiptId = await uploadReceipt(page, image);

    const details = page.getByRole("dialog", { name: "Receipt Details", exact: true });
    const worker = page.waitForResponse((response) => new URL(response.url()).pathname === WORKER_PATH);
    // The scan's result is sent only once the picture has been read.
    page.setDefaultTimeout(SCAN_TIMEOUT_MS);
    const saved = await submitStep(page, SCAN, () => details.getByRole("button", { name: "Run OCR Scan", exact: true }).click());
    expect(saved.status()).toBe(200);
    await readBack(SCAN, SCANNED_TOTAL, {
      api: async () => {
        const receipt = await page.request.get(`/api/receipts/${receiptId}`);
        expect(receipt.status()).toBe(200);
        return responseValue((await receipt.json()).data.ocrData?.amount, "scanned amount");
      },
      db: () => storedValue("SELECT ocr_data->>'amount' AS value FROM pending_receipts WHERE id=$1 AND household_id=$2",
        [receiptId, fixture.householdId]),
    });
    await expect(details.getByLabel("Total Amount", { exact: true })).toHaveValue(SCANNED_TOTAL);

    for (const response of [opened, await worker]) {
      const policy = response?.headers()["content-security-policy"] ?? "";
      expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
      expect(policy).toContain("worker-src 'self';");
    }
    await expectNoCspViolations(page, "/receipts");
  } finally {
    // Pages first: with one still open, the first request to finish lets go of every other one mid-answer.
    for (const page of context.pages()) await page.close();
    await context.unrouteAll({ behavior: "wait" });
    await context.close();
  }
});
