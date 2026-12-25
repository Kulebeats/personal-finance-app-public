import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { carryUploadedFile, drawReceipt } from "./utils/receipt-scan";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

/**
 * NEW-37: the details window saves a note only when it was changed, and a saved
 * file can be opened, downloaded and deleted. Its download address was once
 * wrong, so every open and download failed.
 */
const NAME = "NEW-37 market shop";
const FILE = "market-slip.png";
const SLIP_WIDTH = 900;
const STORED_NOTE = "Synthetic first note";
const NEW_NOTE = "Synthetic second note";
const NOTE: SubmitStep = {
  name: "transaction-note", method: "PUT", path: /^\/api\/transactions\/[0-9a-f-]+$/, corruptField: "notes",
};
const DELETE_FILE: SubmitStep = {
  name: "attachment-delete", method: "DELETE", path: /^\/api\/transactions\/[0-9a-f-]+\/attachments\/[0-9a-f-]+$/,
};

testWithMutants("a transaction keeps an edited note and a file that opens, downloads and is deleted", {
  corrupt: [NOTE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID(), transactionId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, initial_balance, balance)
      VALUES ($1, $2, 'NEW-37 purse', 'cash', 'ZMW', 100, 75)`, [accountId, fixture.householdId]);
    await client.query(`INSERT INTO transactions
      (id, household_id, account_id, category_id, owner_user_id, date, name, amount, type, currency, notes)
      VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, $6, 25, 'expense', 'ZMW', $7)`,
    [transactionId, fixture.householdId, accountId, fixture.expenseCategoryId, fixture.userId, NAME, STORED_NOTE]);
  });
  const filesPath = `/api/transactions/${transactionId}/attachments`;
  const row = page.getByRole("button", { name: new RegExp(`^View ${NAME}, `) });
  const details = page.getByRole("dialog", { name: "Transaction details", exact: true });
  const notes = details.getByRole("textbox", { name: "Notes", exact: true });
  const editor = page.getByRole("dialog", { name: "Edit Transaction", exact: true });

  await signInAs(page, fixture);
  const noteWrites: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && NOTE.path instanceof RegExp && NOTE.path.test(new URL(request.url()).pathname)) {
      noteWrites.push(request.url());
    }
  });

  // Passing through the box saves nothing; a changed note is saved once.
  await page.goto("/transactions");
  await row.click();
  await expect(notes).toHaveValue(STORED_NOTE);
  await notes.focus();
  await notes.press("Tab");
  await expect(notes).not.toBeFocused();
  await notes.fill(NEW_NOTE);
  const saved = await submitStep(page, NOTE, () => notes.press("Tab"));
  expect(saved.status()).toBe(200);
  await page.reload();
  await row.click();
  await readBack(NOTE, NEW_NOTE, {
    api: async () => {
      const response = await page.request.get(`/api/transactions/${transactionId}`);
      expect(response.status()).toBe(200);
      return responseValue((await response.json()).data.notes, "notes");
    },
    database: () => storedValue("SELECT notes AS value FROM transactions WHERE id = $1", [transactionId]),
    shown: async () => {
      await expect(notes).toBeVisible();
      return notes.inputValue();
    },
  });
  expect(noteWrites).toHaveLength(1);

  // Attach a file through the editor's own button.
  await details.getByRole("button", { name: "Edit transaction", exact: true }).click();
  await expect(editor.getByText("No attachments yet", { exact: true })).toBeVisible();
  const slip = await drawReceipt(page);
  await carryUploadedFile(page, slip, filesPath, FILE);
  const uploaded = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === filesPath);
  const choosing = page.waitForEvent("filechooser");
  await editor.getByRole("button", { name: "Upload attachment", exact: true }).click();
  await (await choosing).setFiles({ name: FILE, mimeType: "image/png", buffer: slip });
  const upload = await uploaded;
  expect(upload.status()).toBe(201);
  const { id: attachmentId } = (await upload.json()).data as { id: string };

  // The real picture opens, and Escape closes only the preview.
  const opener = editor.getByRole("button", { name: `Preview ${FILE}`, exact: true });
  await opener.click();
  const preview = page.getByRole("dialog", { name: FILE, exact: true });
  const picture = preview.getByRole("img", { name: FILE, exact: true });
  await expect.poll(() => picture.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(SLIP_WIDTH);
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(editor).toBeVisible();
  await expect(opener).toBeFocused();

  const downloading = page.waitForEvent("download");
  await editor.getByRole("button", { name: `Download ${FILE}`, exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(FILE);
  expect((await readFile(await download.path())).equals(slip), "the downloaded file is the one attached").toBe(true);

  // A delete asks first, then removes the file and leaves the transaction.
  await editor.getByRole("button", { name: `Delete ${FILE}`, exact: true }).click();
  const question = page.getByRole("alertdialog", { name: "Delete this attachment?", exact: true });
  const deleted = await submitStep(page, DELETE_FILE,
    () => question.getByRole("button", { name: "Delete attachment", exact: true }).click());
  expect(deleted.status()).toBe(200);
  await expect(editor.getByText("No attachments yet", { exact: true })).toBeVisible();
  const stored = await withFixtureClient(async (client) => ({
    files: (await client.query("SELECT id FROM transaction_attachments WHERE transaction_id = $1", [transactionId])).rows,
    shop: (await client.query("SELECT amount::text AS amount, notes FROM transactions WHERE id = $1", [transactionId])).rows,
    audits: (await client.query<{ action: string }>(
      "SELECT action FROM audit_logs WHERE entity_type = 'transaction_attachment' AND entity_id = $1 ORDER BY created_at, id",
      [attachmentId])).rows.map(({ action }) => action),
  }));
  expect(stored).toEqual({ files: [], shop: [{ amount: "25.00", notes: NEW_NOTE }], audits: ["CREATE", "DELETE"] });
});
