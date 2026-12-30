import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedMoney } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const EDIT: SubmitStep = {
  name: "recurring-edit", method: "PUT", path: /^\/api\/recurring\/[0-9a-f-]+$/, corruptField: "amount.amount",
};

/** A day next year, so the bill is never overdue or past its end date when the test runs. */
const nextYear = (monthDay: string) => `${new Date().getUTCFullYear() + 1}-${monthDay}`;

testWithMutants("a monthly bill moves to a new day, amount and end date, and stays on that day until it ends", {
  corrupt: [EDIT],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID(), ruleId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, balance)
      VALUES ($1, $2, 'Synthetic Mopane Cash', 'checking', 'ZMW', '500.00')`, [accountId, fixture.householdId]);
    // The days are those the app stores for a bill first due on 15 January.
    await client.query(`INSERT INTO recurring_transactions
      (id, household_id, account_id, name, amount, type, frequency, start_date, next_due_date, day_of_month, day_of_week)
      VALUES ($1, $2, $3, 'Synthetic Mopane Rent', '120.00', 'expense', 'monthly', $4, $4, 15, $5)`,
    [ruleId, fixture.householdId, accountId, nextYear("01-15"), new Date(nextYear("01-15")).getUTCDay()]);
  });
  const stored = async () => (await withFixtureClient((client) => client.query(
    `SELECT next_due_date::text AS due, end_date::text AS ends, day_of_month AS day FROM recurring_transactions
     WHERE id = $1 AND household_id = $2`, [ruleId, fixture.householdId]))).rows;

  await signInAs(page, fixture);
  const row = page.getByTestId("recurring-rule-row").filter({ hasText: "Synthetic Mopane Rent" });
  const openList = async () => {
    await page.goto("/recurring");
    await page.getByRole("button", { name: "List view", exact: true }).click();
    await expect(row).toBeVisible();
  };
  await openList();
  const choose = async (item: string) => {
    await row.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: item, exact: true }).click();
  };

  await choose("Edit");
  const dialog = page.getByRole("dialog", { name: "Edit Recurring Transaction", exact: true });
  await expect(dialog.getByLabel("Next Due Date", { exact: true })).toHaveValue(nextYear("01-15"));
  await dialog.getByLabel("Confirm a newly entered amount in ZMW", { exact: true }).check();
  await dialog.getByLabel("Amount", { exact: true }).fill("145.55");
  await dialog.getByLabel("Next Due Date", { exact: true }).fill(nextYear("02-20"));
  await dialog.getByLabel("End Date", { exact: true }).fill(nextYear("04-30"));
  const saved = await submitStep(page, EDIT, () => dialog.getByRole("button", { name: "Save Changes", exact: true }).click());
  expect(saved.status()).toBe(200);
  await expect(dialog).toBeHidden();
  await readBack(EDIT, moneyValue("145.55", "ZMW"), {
    database: () => storedMoney(`SELECT r.amount::text AS amount, a.currency FROM recurring_transactions r
      JOIN accounts a ON a.id = r.account_id WHERE r.id = $1 AND r.household_id = $2`, [ruleId, fixture.householdId]),
    api: async () => {
      const response = await page.request.get(`/api/recurring/${ruleId}`, {
        headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
      });
      expect(response.status()).toBe(200);
      return responseValue((await response.json() as { data: { amount: unknown } }).data.amount, "amount");
    },
  });
  await expect(row.getByTestId("recurring-rule-amount")).toHaveText("-K145.55");
  expect(await stored()).toEqual([{ due: nextYear("02-20"), ends: nextYear("04-30"), day: 20 }]);

  // Each later occurrence stays on the 20th; before, the second one returned to the 15th.
  for (const due of ["03-20", "04-20", "05-20"].map(nextYear)) {
    const [skipped] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/recurring/${ruleId}/skip`),
      choose("Skip next"),
    ]);
    expect(skipped.status()).toBe(200);
    expect((await skipped.json()).data.nextDueDate).toBe(due);
    // The list shows only the day, so read it afresh: a skip from the old list would name the date already skipped.
    if (due <= nextYear("04-30")) await openList();
  }
  // 20 May is after the end date, so the bill has ended and nothing was paid.
  await expect(row).toHaveCount(0);
  const { rows } = await withFixtureClient((client) => client.query(
    `SELECT a.balance::text AS balance, (SELECT count(*)::int FROM transactions t WHERE t.account_id = a.id) AS payments,
       (SELECT count(*)::int FROM audit_logs l WHERE l.entity_type = 'recurring_rule' AND l.entity_id = $2 AND l.user_id = $3
         AND l.details->'oldValue'->>'nextDueDate' = $4 AND l.details->'newValue'->>'nextDueDate' = $5
         AND l.details->'newValue'->>'endDate' = $6) AS edits
     FROM accounts a WHERE a.id = $1`, [accountId, ruleId, fixture.userId, nextYear("01-15"), nextYear("02-20"), nextYear("04-30")]));
  expect(rows).toEqual([{ balance: "500.00", payments: 0, edits: 1 }]);
});
