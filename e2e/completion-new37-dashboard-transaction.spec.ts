import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue, storedMoney } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { ledgerRequest } from "./utils/write-ledger";

/**
 * NEW-37: a transaction opened from the Dashboard once showed a form whose Save
 * and Delete did nothing. It now shows the saved values and hands over to the
 * app's own editor, so both actions must reach the database.
 */
const TRANSACTION_PATH = /^\/api\/transactions\/[0-9a-f-]+$/;
const EDIT: SubmitStep = {
  name: "dashboard-transaction-edit", method: "PUT", path: TRANSACTION_PATH, corruptField: "amount",
};
const DELETE: SubmitStep = { name: "dashboard-transaction-delete", method: "DELETE", path: TRANSACTION_PATH };
// The app tidies a typed name, so use one it keeps as it is.
const NAME = "Dashboard Groceries";

testWithMutants("a dashboard transaction opens as saved, then is changed and deleted", {
  corrupt: [EDIT],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await withFixtureClient(client => client.query(`INSERT INTO accounts (id, household_id, name, type, currency, initial_balance, balance)
      VALUES ($1, $2, 'NEW-37 cash', 'cash', 'ZMW', 100, 100)`, [accountId, fixture.householdId]));
  const balance = () => storedMoney("SELECT balance::text AS amount, currency FROM accounts WHERE id=$1", [accountId]);
  const row = page.getByRole("button", { name: `View transaction ${NAME}`, exact: true });
  const details = page.getByRole("dialog", { name: "Transaction Details", exact: true });
  const editor = page.getByRole("dialog", { name: "Edit Transaction", exact: true });

  await signInAs(page, fixture);
  // Create it as the app does, so the edit can reverse a recorded balance change.
  const { csrfToken } = await (await page.request.get("/api/csrf-token")).json();
  const created = await ledgerRequest(page.request).post("/api/transactions", {
    headers: { "x-csrf-token": csrfToken, "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
    data: { accountId, categoryId: fixture.expenseCategoryId, type: "expense", name: NAME,
      date: new Date().toISOString().slice(0, 10), amount: { amount: "25.00", currency: "ZMW" } },
  });
  expect(created.status()).toBe(201);
  const transactionId: string = (await created.json()).data.id;
  expect(await balance()).toBe(moneyValue("75.00", "ZMW"));
  await page.goto("/");
  await row.click();
  await expect(details).toContainText(new RegExp(kwacha("25.00")));
  await expect(details).toContainText("NEW-37 cash");
  await details.getByRole("button", { name: "Edit transaction", exact: true }).click();
  await expect(details).toBeHidden();

  const amount = editor.getByPlaceholder("0.00", { exact: true });
  await expect(amount).toHaveValue(/^25(?:\.00)?$/);
  await amount.fill("40.00");
  await expect(amount).toHaveValue("40.00");
  const edited = await submitStep(page, EDIT,
    () => editor.getByRole("button", { name: "Save Changes", exact: true }).click());
  expect(edited.status()).toBe(200);
  await readBack(EDIT, moneyValue("40.00", "ZMW"), {
    api: async () => responseValue((await edited.json()).data?.amount, "amount"),
    database: () => storedMoney("SELECT amount::text AS amount, currency FROM transactions WHERE id=$1", [transactionId]),
  });
  await expect(editor).toBeHidden();
  expect(await balance()).toBe(moneyValue("60.00", "ZMW"));

  await page.reload();
  await expect(row).toContainText(new RegExp(kwacha("40.00")));
  await row.click();
  await details.getByRole("button", { name: "Edit transaction", exact: true }).click();
  await editor.getByRole("button", { name: "Delete", exact: true }).click();
  const question = page.getByRole("alertdialog", { name: "Delete Transaction", exact: true });
  const deleted = await submitStep(page, DELETE,
    () => question.getByRole("button", { name: "Delete", exact: true }).click());
  expect(deleted.ok()).toBe(true);
  await expect(row).toHaveCount(0);
  expect(await balance()).toBe(moneyValue("100.00", "ZMW"));
});
