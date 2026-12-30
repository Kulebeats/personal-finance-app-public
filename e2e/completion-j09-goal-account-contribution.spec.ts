import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedMoney, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const CURRENCY = "ZMW", GOAL_NAME = "Synthetic school fees", ACCOUNT_NAME = "Contribution checking";
const FIRST = "120.50", SECOND = "100.00";
const CONTRIBUTE: SubmitStep = {
  name: "goal-account-contribution", method: "POST", path: /^\/api\/goals\/[0-9a-f-]+\/contributions\/from-account$/, corruptField: "amount",
};
const TOUCH_PX = 44, PHONE_WIDTH = 320;

async function expectTouchable(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const area = await control.boundingBox();
  if (!area) throw new Error("a control of the contribution dialog is not on the screen");
  expect(Math.min(area.width, area.height), await control.innerText()).toBeGreaterThanOrEqual(TOUCH_PX);
  expect(area.x).toBeGreaterThanOrEqual(0);
  expect(area.x + area.width, await control.innerText()).toBeLessThanOrEqual(PHONE_WIDTH);
}

testWithMutants("a goal is paid from an account, and going past its target needs a yes", {
  corrupt: [CONTRIBUTE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const { householdId, userId } = fixture;
  const goalId = randomUUID(), accountId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private)
      VALUES ($1, $2, $3, 'checking', 2000, $4, false)`, [accountId, householdId, ACCOUNT_NAME, CURRENCY]);
    await client.query(`INSERT INTO goals (id, household_id, created_by, name, type, goal_type, currency, target_amount, current_amount, spending_reduces_progress)
      VALUES ($1, $2, $3, $4, 'save_up', 'other', $5, 200, 0, false)`, [goalId, householdId, userId, GOAL_NAME, CURRENCY]);
  });
  const headers = { "x-capital-subject": userId, "x-capital-household": householdId };
  const storedGoal = () => storedMoney("SELECT current_amount::text AS amount, currency FROM goals WHERE id = $1", [goalId]);
  const storedBalance = () => storedMoney("SELECT balance::text AS amount, currency FROM accounts WHERE id = $1", [accountId]);
  const expenses = () => storedValue(`SELECT coalesce(string_agg(amount::text, ',' ORDER BY created_at), 'none') AS value
    FROM transactions WHERE account_id = $1 AND type = 'expense' AND is_excluded_from_budget`, [accountId]);

  await signInAs(page, fixture);
  await page.goto("/goals");
  await page.getByRole("heading", { name: GOAL_NAME, exact: true, level: 3 }).click();
  const detail = page.getByRole("dialog", { name: "Goal details", exact: true });
  await detail.getByRole("tab", { name: "Transfers", exact: true }).click();
  const openDialog = detail.getByRole("button", { name: "New transfer", exact: true });
  await openDialog.click();
  const dialog = page.getByRole("dialog", { name: "Transfer / Contribute", exact: true });
  const from = dialog.getByRole("combobox", { name: "From account", exact: true });
  const amount = dialog.getByLabel("Amount", { exact: true });
  const send = dialog.getByRole("button", { name: "Transfer", exact: true });

  // Opened from the goal, the account tab pays into it and waits for an account to be chosen.
  await dialog.getByRole("tab", { name: "From Account", exact: true }).click();
  await expect(dialog.getByRole("combobox", { name: "To goal", exact: true })).toHaveText(GOAL_NAME);
  await expect(from).toHaveText("Select source account");
  await amount.fill(FIRST);
  await expect(send).toBeDisabled();
  await selectRadixOption(page, from, new RegExp(`^${ACCOUNT_NAME}`));
  await page.setViewportSize({ width: PHONE_WIDTH, height: 812 });
  // The dialog animates to its phone width; measure it once it has settled there.
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBeLessThan(PHONE_WIDTH - 2 * 15);
  expect(await dialog.evaluate((box) => box.scrollWidth - box.clientWidth), "nothing is cut off sideways").toBe(0);
  const date = dialog.getByRole("button", { name: /^\w+ \d+(st|nd|rd|th), \d{4}$/ });
  for (const control of [from, amount, date, send, dialog.getByRole("button", { name: "Cancel", exact: true })]) await expectTouchable(control);
  await page.setViewportSize({ width: 1280, height: 800 });

  const paid = await submitStep(page, CONTRIBUTE, () => send.click());
  expect(paid.status()).toBe(201);
  await readBack(CONTRIBUTE, moneyValue(FIRST, CURRENCY), {
    api: async () => {
      const response = await page.request.get(`/api/goals/${goalId}`, { headers });
      expect(response.status()).toBe(200);
      const body = await response.json() as { data: { currentAmount: unknown } };
      return responseValue(body.data.currentAmount, "currentAmount");
    },
    goal: storedGoal,
    expense: () => storedMoney("SELECT amount::text AS amount, currency FROM transactions WHERE account_id = $1", [accountId]),
    account: () => storedMoney("SELECT (2000 - balance)::text AS amount, currency FROM accounts WHERE id = $1", [accountId]),
  });
  await expect(dialog).toBeHidden();
  await expect(page.getByText(`Added ${FIRST} ${CURRENCY} to ${GOAL_NAME}.`, { exact: true })).toBeVisible();

  // 120.50 + 100.00 is past the 200.00 target: nothing is sent until that is confirmed.
  await openDialog.click();
  await dialog.getByRole("tab", { name: "From Account", exact: true }).click();
  await selectRadixOption(page, from, new RegExp(`^${ACCOUNT_NAME}`));
  await amount.fill(SECOND);
  const confirm = dialog.getByRole("checkbox", { name: "This takes the goal past its target. Record it anyway.", exact: true });
  await expect(confirm).toBeVisible();
  await expect(send).toBeDisabled();
  expect(await expenses()).toBe(FIRST);
  await confirm.click();
  expect((await submitStep(page, CONTRIBUTE, () => send.click())).status()).toBe(201);
  await expect(dialog).toBeHidden();
  expect(await expenses()).toBe(`${FIRST},${SECOND}`);
  expect(await storedGoal()).toBe(moneyValue("220.50", CURRENCY));
  expect(await storedBalance()).toBe(moneyValue("1779.50", CURRENCY));

  // Each payment is one audited expense and one audited link.
  expect(await storedValue(`SELECT string_agg(action || ' ' || entity_type, ',' ORDER BY action, entity_type) AS value
    FROM audit_logs WHERE household_id = $1 AND user_id = $2 AND action IN ('CREATE', 'LINK')`, [householdId, userId]))
    .toBe("CREATE transaction,CREATE transaction,LINK goal,LINK goal");

  await page.goto("/accounts");
  await expect(page.getByText(ACCOUNT_NAME, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/^K\s?1,779\.50$/).first()).toBeVisible();
});
