import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { kwacha, storedMoney, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

/** Its corrupt mutant moves one kwacha more than the amount shown. */
const MOVE: SubmitStep = { name: "budget-move", method: "POST", path: "/api/budgets/move", corruptField: "amount" };
const CLEAR: SubmitStep = { name: "budget-clear", method: "POST", path: "/api/budgets/clear" };
const TOUCH_PX = 44, PHONE_WIDTH = 320;
const THIS_MONTH = "date_trunc('month', now() AT TIME ZONE 'Africa/Lusaka')::date";

/** Dining: 500.00 limit, 620.00 spent this month. Transport: 800.00 limit, 100.00 spent. A flex budget is kept beside them. */
async function seed(fixture: CompletionFixture) {
  const ids = { dining: randomUUID(), transport: randomUUID() };
  await withFixtureClient(async (client) => {
    await client.query("UPDATE households SET time_zone='Africa/Lusaka' WHERE id=$1", [fixture.householdId]);
    await client.query("UPDATE household_preferences SET budget_system='category' WHERE household_id=$1", [fixture.householdId]);
    const accountId = randomUUID();
    await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private)
      VALUES ($1, $2, 'Move checking', 'checking', 2000, 'ZMW', false)`, [accountId, fixture.householdId]);
    for (const [budgetId, name, limit, spent] of [[ids.dining, "Dining", "500", "620"], [ids.transport, "Transport", "800", "100"]]) {
      const categoryId = randomUUID();
      await client.query(`INSERT INTO categories (id, household_id, group_id, name, display_order, include_in_budget)
        SELECT $1, household_id, group_id, $2, 1, true FROM categories WHERE id=$3`, [categoryId, name, fixture.expenseCategoryId]);
      await client.query(`INSERT INTO budgets (id, household_id, name, category_id, amount, currency, period, created_month, limit_since_month)
        VALUES ($1, $2, $3, $4, $5, 'ZMW', 'monthly', ${THIS_MONTH}, ${THIS_MONTH})`, [budgetId, fixture.householdId, name, categoryId, limit]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, $5, $6, 'ZMW', 'expense', ${THIS_MONTH})`,
      [fixture.householdId, accountId, categoryId, fixture.userId, `${name} bill`, spent]);
    }
    await client.query(`INSERT INTO budgets (household_id, name, amount, currency, period, is_flex_bucket, created_month, limit_since_month)
      VALUES ($1, 'Flexible', 300, 'ZMW', 'monthly', true, ${THIS_MONTH}, ${THIS_MONTH})`, [fixture.householdId]);
  });
  return ids;
}

const row = (page: Page, name: string, budgeted: string, spent: string, left: string) =>
  page.getByRole("button", { name: new RegExp(`^${name} budget category, ${kwacha(budgeted)} budgeted, ${kwacha(spent)} spent, ${left}$`) });
const remaining = (amount: string) => `${kwacha(amount)} remaining`;

async function expectTouchable(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const area = await control.boundingBox();
  if (!area) throw new Error("a control of the move dialog is not on the screen");
  expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(TOUCH_PX);
  expect(area.x).toBeGreaterThanOrEqual(0);
  expect(area.x + area.width).toBeLessThanOrEqual(PHONE_WIDTH);
}

testWithMutants("an overspent budget is topped up from another for one month, and all limits are cleared on request", {
  corrupt: [MOVE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const ids = await seed(fixture);
  const monthLimit = (id: string) => storedValue(`SELECT coalesce(string_agg(start_date::text || ' ' || budget_amount || ' ' || currency, ';'), 'none') AS value
    FROM budget_periods WHERE budget_id=$1`, [id]);
  const month = await storedValue(`SELECT ${THIS_MONTH}::text AS value`, []);
  const servedLimit = async () => {
    const [year, monthNumber] = month.split("-").map(Number);
    const response = await page.request.get(`/api/budgets/forecast?year=${year}&month=${monthNumber}&months=1`, {
      headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
    });
    expect(response.status()).toBe(200);
    interface Period { year: number; month: number; amount: { amount: string; currency: string } | null }
    const { data } = await response.json() as { data: { budgets: { id: string; periods: Period[] }[] } };
    const period = data.budgets.find((budget) => budget.id === ids.dining)?.periods
      .find((candidate) => candidate.year === year && candidate.month === monthNumber);
    if (!period?.amount) throw new Error(`the forecast has no Dining limit for ${month}`);
    return period.amount;
  };

  await signInAs(page, fixture);
  await page.goto("/budget");
  const dining = page.getByRole("button", { name: /^Move money for Dining, .+ over budget$/ });
  await dining.click();
  const dialog = page.getByRole("dialog", { name: "Move money", exact: true });
  const from = dialog.getByRole("combobox", { name: "From", exact: true });
  const to = dialog.getByRole("combobox", { name: "To", exact: true });
  const amount = dialog.getByLabel("Amount", { exact: true });
  const move = dialog.getByRole("button", { name: "Move", exact: true });

  // It opens on what the overspent budget needs; where the money comes from is the user's choice.
  await expect(to).toHaveText("Dining");
  await expect(from).toHaveText("Select source budget");
  await expect(amount).toHaveValue("120.00");
  await expect(move).toBeDisabled();
  await selectRadixOption(page, from, "Transport");
  await dialog.getByRole("radio", { name: /^This month only/ }).click();
  await page.setViewportSize({ width: PHONE_WIDTH, height: 812 });
  for (const control of [amount, move, dialog.getByRole("button", { name: "Cancel", exact: true })]) await expectTouchable(control);
  await page.setViewportSize({ width: 1280, height: 800 });

  expect((await submitStep(page, MOVE, () => move.click())).status()).toBe(200);
  await readBack(MOVE, moneyValue("120.00", "ZMW"), {
    // What the limit gained over Dining's usual 500.00, in the currency each source gives it.
    api: async () => {
      const { amount: limit, currency } = await servedLimit();
      return storedMoney("SELECT ($1::numeric - 500)::text AS amount, $2::text AS currency", [limit, currency]);
    },
    database: () => storedMoney(`SELECT (budget_amount - 500)::text AS amount, currency
      FROM budget_periods WHERE budget_id=$1 AND start_date=$2`, [ids.dining, month]),
  });
  expect(await monthLimit(ids.dining)).toBe(`${month} 620.00 ZMW`);
  expect(await monthLimit(ids.transport)).toBe(`${month} 680.00 ZMW`);
  await expect(dialog).toBeHidden();
  await expect(row(page, "Dining", "620.00", "620.00", remaining("0.00"))).toBeVisible();
  await expect(row(page, "Transport", "680.00", "100.00", remaining("580.00"))).toBeVisible();

  // Next month keeps the usual limits.
  await page.getByRole("button", { name: "Next month" }).click();
  await expect(row(page, "Dining", "500.00", "0.00", remaining("500.00"))).toBeVisible();
  await expect(row(page, "Transport", "800.00", "0.00", remaining("800.00"))).toBeVisible();
  await page.getByRole("button", { name: "Previous month" }).click();

  // More than the source holds is refused, and what was typed stays to be corrected.
  await page.getByRole("button", { name: /^Move money for Transport, / }).click();
  await expect(from).toHaveText("Transport");
  await selectRadixOption(page, to, "Dining");
  await amount.fill("680.01");
  const refused = page.waitForResponse((response) => response.url().endsWith("/api/budgets/move"));
  await move.click();
  expect((await refused).status()).toBe(400);
  await expect(page.getByText("Failed to move budget", { exact: true })).toBeVisible();
  await expect(amount).toHaveValue("680.01");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await monthLimit(ids.transport)).toBe(`${month} 680.00 ZMW`);

  // Clearing asks first, removes the category limits and keeps the flex budget.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("dialog", { name: "Budget Settings", exact: true }).getByRole("button", { name: "Clear all", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Clear all budget values?", exact: true });
  const count = () => storedValue("SELECT string_agg(name, ',' ORDER BY name) AS value FROM budgets WHERE household_id=$1", [fixture.householdId]);
  expect(await count()).toBe("Dining,Flexible,Transport");
  expect((await submitStep(page, CLEAR, () => confirm.getByRole("button", { name: "Clear all values", exact: true }).click())).status()).toBe(200);
  await expect(page.getByText("Budgets cleared", { exact: true })).toBeVisible();
  expect(await count()).toBe("Flexible");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /^Move money for / })).toHaveCount(0);

  expect(await storedValue(`SELECT string_agg(action, ',' ORDER BY created_at, id) AS value
    FROM audit_logs WHERE household_id=$1 AND entity_type='budget'`, [fixture.householdId])).toBe("TRANSFER,DELETE");
});
