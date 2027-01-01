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
  name: "debt-goal-edit", method: "PUT", path: /^\/api\/goals\/[0-9a-f-]+$/, corruptField: "monthlyPayment.amount",
};
const CARD = "Synthetic J09 card";
const LOAN = "Synthetic J09 loan";

// The expected plans are worked out by hand: each month adds a twelfth of the yearly rate, then takes the payment.
testWithMutants("a debt's payoff plan follows its new terms, and two debts are compared both ways", {
  corrupt: [EDIT],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const { householdId, userId } = fixture;
  const cardGoalId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("UPDATE households SET time_zone = 'Africa/Lusaka' WHERE id = $1", [householdId]);
    for (const [goalId, name, currency, balance, rate, monthly] of [
      [cardGoalId, CARD, "ZMW", "1000.00", "12.00", "500.00"],
      [randomUUID(), LOAN, "ZMW", "2000.00", "36.00", "100.00"],
      [randomUUID(), "Synthetic J09 dollar loan", "USD", "300.00", "5.00", "50.00"],
    ]) {
      const accountId = randomUUID();
      await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, balance, is_asset)
        VALUES ($1, $2, $3, 'loan', $4, $5::numeric * -1, false)`, [accountId, householdId, `${name} account`, currency, balance]);
      await client.query(`INSERT INTO goals (id, household_id, created_by, name, type, goal_type, currency, target_amount,
        current_amount, original_balance, debt_account_id, interest_rate, minimum_payment, monthly_payment, payoff_method)
        VALUES ($1, $2, $3, $4, 'pay_down', 'credit_card', $5, 0, $6, $6, $7, $8, 100, $9, 'custom')`,
      [goalId, householdId, userId, name, currency, balance, accountId, rate, monthly]);
    }
  });
  /** The household's own date some calendar months from now. */
  const dueIn = async (months: number) => (await withFixtureClient((client) => client.query<{ day: string }>(
    `SELECT ((now() AT TIME ZONE time_zone)::date + make_interval(months => $2))::date::text AS day
     FROM households WHERE id = $1`, [householdId, months]))).rows[0].day;
  const shownDay = async (months: number) => page.evaluate((day) => {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(year, month - 1, date).toLocaleDateString();
  }, await dueIn(months));

  await signInAs(page, fixture);
  await page.goto("/goals");
  await page.getByRole("tab", { name: "Pay Down", exact: true }).click();
  await page.getByRole("heading", { name: CARD, exact: true, level: 3 }).click();
  const dialog = page.getByRole("dialog", { name: "Goal details", exact: true });
  const figure = (label: string) => dialog.getByText(label, { exact: true }).locator("xpath=following-sibling::*[1]");
  const expectPlan = async (plan: { months: number; interest: string; total: string }) => {
    await expect(figure("Total interest")).toHaveText(plan.interest);
    await expect(figure("Total payment")).toHaveText(plan.total);
    await expect(figure("Months to payoff")).toHaveText(String(plan.months));
    await expect(figure("Payoff date")).toHaveText(await shownDay(plan.months));
  };
  const scenario = dialog.getByRole("combobox", { name: "Payoff scenario", exact: true });
  await expectPlan({ months: 3, interest: "K15.25", total: "K1,015.25" });

  // Nothing is worked out until there is a payment to work it out from.
  const calculate = dialog.getByRole("button", { name: "Calculate", exact: true });
  await calculate.click();
  await expect(dialog.getByRole("alert")).toHaveText("Enter a monthly payment above zero.");
  await dialog.getByLabel("Monthly payment", { exact: true }).fill("600");
  await dialog.getByLabel("One-time payment", { exact: true }).fill("100");
  await calculate.click();
  await expect(scenario).toHaveText("Custom");
  // 900 at 1% a month: 9.00, then 3.09.
  await expectPlan({ months: 2, interest: "K12.09", total: "K1,012.09" });
  const customLine = dialog.getByText(/^Payoff date: .* \| Interest: /);
  await expect(customLine).toHaveText(`Payoff date: ${await dueIn(2)} | Interest: K12.09`);

  await dialog.getByRole("button", { name: /^Edit/ }).click();
  const form = page.getByRole("dialog", { name: /^Edit/ });
  await form.getByLabel("Interest rate (%)", { exact: true }).fill("24");
  await form.getByLabel("Monthly payment", { exact: true }).fill("600");
  const saved = await submitStep(page, EDIT, () => form.getByRole("button", { name: "Save changes", exact: true }).click());
  expect(saved.status()).toBe(200);
  await expect(form).toBeHidden();
  await readBack(EDIT, moneyValue("600.00", "ZMW"), {
    database: () => storedMoney(`SELECT monthly_payment::text AS amount, currency FROM goals
      WHERE id = $1 AND household_id = $2 AND interest_rate = 24`, [cardGoalId, householdId]),
    api: async () => {
      const response = await page.request.get(`/api/goals/${cardGoalId}`, {
        headers: { "x-capital-subject": userId, "x-capital-household": householdId },
      });
      expect(response.status()).toBe(200);
      return responseValue((await response.json() as { data: { monthlyPayment: unknown } }).data.monthlyPayment, "monthlyPayment");
    },
  });
  // The open goal shows the plan for the new rate and payment, and the plan for the old terms is gone.
  await expect(scenario).toHaveText("Current");
  await expectPlan({ months: 2, interest: "K28.40", total: "K1,028.40" });
  await expect(customLine).toHaveCount(0);

  await expect(dialog.getByText("1 pay down goal in another currency is not included.", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Run strategies", exact: true }).click();
  const order = (title: string) => dialog.getByText(title, { exact: true }).locator("xpath=following-sibling::*[1]/*");
  const card = `#1${CARD}(K1,000.00)${await shownDay(12)}`, loan = `#1${LOAN}(K2,000.00)${await shownDay(20)}`;
  await expect(order("Snowball")).toHaveText([card, loan.replace("#1", "#2")]);
  await expect(order("Avalanche")).toHaveText([loan, card.replace("#1", "#2")]);
});
