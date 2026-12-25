import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue, storedMoney } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const CURRENCY = "ZMW";
const GOAL_NAME = "Synthetic J09 school fees";
const AMOUNT = "120.50";
const goalWrite = (name: string, action: string): SubmitStep =>
  ({ name, method: "POST", path: new RegExp(`^/api/goals/[0-9a-f-]+/${action}$`) });
const CONTRIBUTE: SubmitStep = {
  name: "goal-contribution", method: "POST", path: /^\/api\/goals\/[0-9a-f-]+\/contribute$/, corruptField: "amount",
};
const REVERSE = goalWrite("goal-contribution-reverse", "contributions/[0-9a-f-]+/reverse");
const COMPLETE = goalWrite("goal-complete", "complete");
const REOPEN = goalWrite("goal-reopen", "reopen");
const ARCHIVE = goalWrite("goal-archive", "archive");
const RESTORE = goalWrite("goal-restore", "unarchive");

testWithMutants("a goal contribution is reversed and the goal is completed, reopened, archived and restored", {
  corrupt: [CONTRIBUTE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const { householdId, userId } = fixture;
  const goalId = randomUUID();
  await withFixtureClient((client) => client.query(`INSERT INTO goals (id, household_id, created_by, name, type, goal_type,
    currency, target_amount, current_amount, spending_reduces_progress)
    VALUES ($1,$2,$3,$4,'save_up','other',$5,4000,0,false)`, [goalId, householdId, userId, GOAL_NAME, CURRENCY]));
  const headers = { "x-capital-subject": userId, "x-capital-household": householdId };
  const storedGoal = async () => {
    const { rows } = await withFixtureClient((client) => client.query<Record<string, unknown>>(
      `SELECT current_amount::text AS amount, is_completed AS completed, completed_at IS NOT NULL AS "hasDate", is_archived AS archived
       FROM goals WHERE id = $1 AND household_id = $2`, [goalId, householdId]));
    expect(rows).toHaveLength(1);
    return rows[0];
  };

  await signInAs(page, fixture);
  await page.goto("/goals");
  const listed = page.getByRole("heading", { name: GOAL_NAME, exact: true, level: 3 });
  await listed.click();
  const dialog = page.getByRole("dialog", { name: "Goal details", exact: true });
  const openTab = async (name: string) => {
    await dialog.getByRole("tab", { name, exact: true }).click();
    return dialog.getByRole("tabpanel", { name, exact: true });
  };

  const transactions = await openTab("Transactions");
  await transactions.getByRole("button", { name: "Add Contribution", exact: true }).click();
  const form = page.getByRole("dialog", { name: `Add Contribution to ${GOAL_NAME}`, exact: true });
  await form.getByLabel("Amount", { exact: true }).fill(AMOUNT);
  const contributed = await submitStep(page, CONTRIBUTE,
    () => form.getByRole("button", { name: "Add Contribution", exact: true }).click());
  expect(contributed.status()).toBe(201);
  await readBack(CONTRIBUTE, moneyValue(AMOUNT, CURRENCY), {
    api: async () => {
      const response = await page.request.get(`/api/goals/${goalId}`, { headers });
      expect(response.status()).toBe(200);
      const body = await response.json() as { data: { currentAmount: unknown } };
      return responseValue(body.data.currentAmount, "currentAmount");
    },
    contribution: () => storedMoney(`SELECT c.amount::text AS amount, g.currency FROM goal_contributions c
      JOIN goals g ON g.id = c.goal_id WHERE c.goal_id = $1`, [goalId]),
    goal: () => storedMoney("SELECT current_amount::text AS amount, currency FROM goals WHERE id = $1", [goalId]),
  });
  await expect(form).toBeHidden();

  // Taking it back leaves the original in the history, next to its correction.
  await transactions.getByRole("button", { name: new RegExp(`^Reverse contribution of ${kwacha(AMOUNT)} on `) }).click();
  const question = page.getByRole("alertdialog", { name: "Reverse this contribution?", exact: true });
  await question.getByLabel("Reason (optional)", { exact: true }).fill("Synthetic wrong goal");
  const reversed = await submitStep(page, REVERSE,
    () => question.getByRole("button", { name: "Reverse contribution", exact: true }).click());
  expect(reversed.status()).toBe(201);
  await expect(question).toBeHidden();
  await expect(transactions.getByText("Reversed", { exact: true })).toBeVisible();
  await expect(transactions.getByText("Correction", { exact: true })).toBeVisible();
  await expect(transactions.getByText("Synthetic wrong goal", { exact: true })).toBeVisible();
  await expect(transactions.getByRole("button", { name: /^Reverse contribution of / })).toHaveCount(0);
  expect(await storedGoal()).toEqual({ amount: "0.00", completed: false, hasDate: false, archived: false });

  const overview = await openTab("Overview");
  const completed = await submitStep(page, COMPLETE,
    () => overview.getByRole("button", { name: "Mark complete", exact: true }).click());
  expect(completed.status()).toBe(200);
  const reopen = overview.getByRole("button", { name: "Reopen goal", exact: true });
  await expect(reopen).toBeVisible();
  expect(await storedGoal()).toEqual({ amount: "0.00", completed: true, hasDate: true, archived: false });

  const reopened = await submitStep(page, REOPEN, () => reopen.click());
  expect(reopened.status()).toBe(200);
  await expect(overview.getByRole("button", { name: "Mark complete", exact: true })).toBeVisible();
  expect(await storedGoal()).toEqual({ amount: "0.00", completed: false, hasDate: false, archived: false });

  await overview.getByRole("button", { name: "Archive", exact: true }).click();
  const archived = await submitStep(page, ARCHIVE, () => page.getByRole("alertdialog", { name: "Archive goal?", exact: true })
    .getByRole("button", { name: "Archive", exact: true }).click());
  expect(archived.status()).toBe(200);
  await expect(dialog).toBeHidden();
  await expect(listed).toHaveCount(0);

  await page.getByRole("button", { name: "Show archived goals", exact: true }).click();
  await page.getByRole("region", { name: "Archived goals", exact: true })
    .getByRole("heading", { name: GOAL_NAME, exact: true, level: 3 }).click();
  await dialog.getByRole("button", { name: "Restore", exact: true }).click();
  const restored = await submitStep(page, RESTORE, () => page.getByRole("alertdialog", { name: "Restore goal?", exact: true })
    .getByRole("button", { name: "Restore", exact: true }).click());
  expect(restored.status()).toBe(200);
  await expect(dialog.getByRole("button", { name: "Archive", exact: true })).toBeVisible();

  await page.reload();
  await expect(listed).toBeVisible();
  expect(await storedGoal()).toEqual({ amount: "0.00", completed: false, hasDate: false, archived: false });
});
