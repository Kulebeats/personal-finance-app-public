import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue, storedMoney } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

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
const NAME = "NEW-37 dashboard groceries";

testWithMutants("a dashboard transaction opens as saved, then is changed and deleted", {
  corrupt: [EDIT],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID(), transactionId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, initial_balance, balance)
      VALUES ($1, $2, 'NEW-37 cash', 'cash', 'ZMW', 100, 75)`, [accountId, fixture.householdId]);
    await client.query(`INSERT INTO transactions (id, household_id, account_id, category_id, owner_user_id, date, name, amount, type, currency)
      VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, $6, 25, 'expense', 'ZMW')`,
      [transactionId, fixture.householdId, accountId, fixture.expenseCategoryId, fixture.userId, NAME]);
  });
  const balance = () => storedMoney("SELECT balance::text AS amount, currency FROM accounts WHERE id=$1", [accountId]);
  const row = page.getByRole("button", { name: `View transaction ${NAME}`, exact: true });
  const details = page.getByRole("dialog", { name: "Transaction Details", exact: true });
  const editor = page.getByRole("dialog", { name: "Edit Transaction", exact: true });

  await signInAs(page, fixture);
  await page.goto("/");
  await row.click();
  await expect(details).toContainText(new RegExp(kwacha("25.00")));
  await expect(details).toContainText("NEW-37 cash");
  await details.getByRole("button", { name: "Edit transaction", exact: true }).click();
  await expect(details).toBeHidden();

  await editor.getByPlaceholder("0.00", { exact: true }).fill("40.00");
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
