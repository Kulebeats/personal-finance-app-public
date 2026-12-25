import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, test } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { exactKwacha, kwacha, responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const CATEGORY = "Golden Expense";
const BUDGET_SWITCH: SubmitStep = {
  name: "budget-rollover-switch", method: "PUT", path: /^\/api\/budgets\/[0-9a-f-]+$/, corruptField: "rolloverEnabled",
};
const HOUSEHOLD_SWITCH: SubmitStep = {
  name: "household-rollover-switch", method: "PUT", path: "/api/settings/preferences", corruptField: "autoRolloverBudget",
};

/** A 1,000.00 monthly limit set last month, 550.00 of it spent that month, and nothing spent this month. */
async function lastMonthBudget(fixture: CompletionFixture): Promise<string> {
  const budgetId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      const { rows: [{ start }] } = await client.query<{ start: string }>(
        "SELECT (date_trunc('month', now() AT TIME ZONE 'Africa/Lusaka') - interval '1 month')::date::text AS start");
      await client.query("UPDATE households SET time_zone='Africa/Lusaka' WHERE id=$1", [fixture.householdId]);
      await client.query("UPDATE household_preferences SET budget_system='category' WHERE household_id=$1", [fixture.householdId]);
      await client.query("UPDATE categories SET include_in_budget=true WHERE id=$1 AND household_id=$2", [fixture.expenseCategoryId, fixture.householdId]);
      await client.query(`INSERT INTO budgets
        (id, household_id, name, category_id, amount, currency, period, rollover_enabled, created_at, updated_at, created_month, limit_since_month)
        VALUES ($1, $2, $3, $4, 1000, 'ZMW', 'monthly', false, $5::date + interval '12 hours', $5::date + interval '12 hours', $5::date, $5::date)`,
      [budgetId, fixture.householdId, CATEGORY, fixture.expenseCategoryId, start]);
      const accountId = randomUUID();
      await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private)
        VALUES ($1, $2, 'J08 checking', 'checking', 2000, 'ZMW', false)`, [accountId, fixture.householdId]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, 'J08 groceries', 550.00, 'ZMW', 'expense', $5::date + 9)`,
      [fixture.householdId, accountId, fixture.expenseCategoryId, fixture.userId, start]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return budgetId;
}

const categoryRow = (page: Page, figures: string) =>
  page.getByRole("button", { name: new RegExp(`^${CATEGORY} budget category, ${figures}$`) });
const plainFigures = (spent: string, remaining: string) =>
  `${kwacha("1,000.00")} budgeted, ${kwacha(spent)} spent, ${kwacha(remaining)} remaining`;
const CARRIED_FIGURES =
  `${kwacha("1,000.00")} budgeted, ${kwacha("0.00")} spent, includes ${kwacha("450.00")} carried over, ${kwacha("1,450.00")} remaining`;

testWithMutants("last month's unspent budget is carried once, after both rollover switches are on", {
  corrupt: [BUDGET_SWITCH, HOUSEHOLD_SWITCH],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const budgetId = await lastMonthBudget(fixture);
  const headers = { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId };

  await signInAs(page, fixture);
  await page.goto("/budget");
  await categoryRow(page, plainFigures("0.00", "1,000.00")).press("Enter");
  const budgetSwitch = page.getByRole("switch", { name: "Rollover unused budget", exact: true });
  await expect(budgetSwitch).not.toBeChecked();
  await expect(page.getByText(/^Rollover is off for your household, so nothing carries over yet\./)).toBeVisible();
  const saved = await submitStep(page, BUDGET_SWITCH, () => budgetSwitch.click());
  expect(saved.status()).toBe(200);
  await readBack(BUDGET_SWITCH, "true", {
    api: async () => {
      const response = await page.request.get(`/api/budgets/${budgetId}`, { headers });
      expect(response.status()).toBe(200);
      const body = await response.json() as { data: { rolloverEnabled: unknown } };
      return responseValue(body.data.rolloverEnabled, "rolloverEnabled");
    },
    database: () => storedValue("SELECT rollover_enabled::text AS value FROM budgets WHERE id=$1", [budgetId]),
  });

  // The budget's own switch carries nothing until the household allows it.
  await page.reload();
  await expect(categoryRow(page, plainFigures("0.00", "1,000.00"))).toBeVisible();

  await page.goto("/settings/household");
  const householdSwitch = page.getByRole("switch", { name: "Roll over unspent budget", exact: true });
  await expect(householdSwitch).not.toBeChecked();
  await expect(householdSwitch).toBeEnabled();
  const allowed = await submitStep(page, HOUSEHOLD_SWITCH, () => householdSwitch.click());
  expect(allowed.status()).toBe(200);
  await readBack(HOUSEHOLD_SWITCH, "true", {
    api: async () => {
      const response = await page.request.get("/api/settings/preferences", { headers });
      expect(response.status()).toBe(200);
      const body = await response.json() as { data: { preferences: { autoRolloverBudget: unknown } } };
      return responseValue(body.data.preferences.autoRolloverBudget, "autoRolloverBudget");
    },
    database: () => storedValue("SELECT auto_rollover_budget::text AS value FROM household_preferences WHERE household_id=$1", [fixture.householdId]),
  });

  // Reading the month again never adds the 450.00 a second time.
  for (const visit of ["first", "second"]) {
    await test.step(`${visit} visit`, async () => {
      await page.goto("/budget");
      await expect(categoryRow(page, CARRIED_FIGURES)).toBeVisible();
      // The category, its group and the Expenses section agree on what remains.
      await expect(page.getByText(exactKwacha("1,450.00"))).toHaveCount(3);
      await expect(page.getByText(new RegExp(`^${kwacha("1,450.00")} remaining$`))).toBeVisible();
    });
  }

  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(categoryRow(page, plainFigures("550.00", "450.00"))).toBeVisible();
});
