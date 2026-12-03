import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, test, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const CURRENCY = "ZMW";
const GOAL_NAME = "Synthetic FIN-09 savings";
const PARTIAL_AMOUNT = "125.75";
const ASSIGN = { method: "POST", path: /^\/api\/goals\/[0-9a-f-]+\/assign-account$/, bindField: "accountId" } as const;
const PARTIAL: SubmitStep = { ...ASSIGN, name: "partial-assignment", corruptField: "partialAmount" };
const FULL: SubmitStep = { ...ASSIGN, name: "full-balance-assignment" };

async function openAssignmentForm(page: Page, accountName: string, openingBalance: string) {
  const fixture = await createCompletionFixture();
  const { householdId, userId } = fixture;
  const goalId = randomUUID(), accountId = randomUUID();
  await withFixtureClient(async client => {
    await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, initial_balance, balance, is_private)
      VALUES ($1,$2,$3,'checking',$4,$5,$5,false)`, [accountId, householdId, accountName, CURRENCY, openingBalance]);
    // Both fixtures stay below the first goal milestone, isolating assignment persistence.
    await client.query(`INSERT INTO goals (id, household_id, created_by, name, type, goal_type, currency,
      target_amount, current_amount, spending_reduces_progress)
      VALUES ($1,$2,$3,$4,'save_up','vacation',$5,4000,0,false)`, [goalId, householdId, userId, GOAL_NAME, CURRENCY]);
  });
  const goalPath = `/api/goals/${goalId}`;
  const assignmentStatuses: number[] = [];
  page.on("response", response => {
    if (response.request().method() === "POST" && new URL(response.url()).pathname === `${goalPath}/assign-account`) {
      assignmentStatuses.push(response.status());
    }
  });
  await signInAs(page, fixture);
  await page.goto("/goals");
  await page.getByRole("heading", { name: GOAL_NAME, exact: true, level: 3 }).click();
  const dialog = page.getByRole("dialog", { name: "Goal details", exact: true });
  await dialog.getByRole("tab", { name: "Assignments", exact: true }).click();
  const panel = dialog.getByRole("tabpanel", { name: "Assignments", exact: true });
  const assign = panel.getByRole("button", { name: "Assign", exact: true });
  const type = panel.getByRole("combobox").filter({ hasText: /^Full balance$/ });
  const amount = panel.getByRole("spinbutton");
  await expect(type).toBeVisible();
  await expect(amount).toBeDisabled();
  await expect(assign).toBeDisabled();
  await selectRadixOption(page, panel.getByRole("combobox").filter({ hasText: /^Select account$/ }), accountName);
  await expect(assign).toBeEnabled();
  return { userId, householdId, goalId, accountId, goalPath, panel, type, amount, assign, assignmentStatuses };
}

type AssignmentForm = Awaited<ReturnType<typeof openAssignmentForm>>;
type Assignment = {
  id: string;
  goalId: string;
  accountId: string;
  assignmentType: "partial_balance" | "full_balance";
  autoUpdate: boolean;
};

async function submitAssignment(page: Page, form: AssignmentForm, step: SubmitStep) {
  const response = await submitStep(page, step, () => form.assign.click(), { bound: form.accountId });
  expect(response.status()).toBe(201);
  expect(new URL(response.url()).pathname).toBe(`${form.goalPath}/assign-account`);
  const request = response.request();
  expect(await request.headerValue("x-capital-subject")).toBe(form.userId);
  expect(await request.headerValue("x-capital-household")).toBe(form.householdId);
  expect(Boolean(await request.headerValue("x-csrf-token"))).toBe(true);
  const body = await response.json() as { success: boolean; data: { assignment: Assignment } };
  expect(body.success).toBe(true);
  return { id: body.data.assignment.id, request };
}

async function getAssignment(page: Page, form: AssignmentForm) {
  const response = await page.request.get(`${form.goalPath}/assignments`, { headers: {
    "x-capital-subject": form.userId, "x-capital-household": form.householdId,
  } });
  expect(response.status()).toBe(200);
  const body = await response.json() as { success: boolean; data: Array<Assignment & { partialAmount: unknown }> };
  expect(body.success).toBe(true);
  expect(body.data).toHaveLength(1);
  return body.data[0];
}

async function storedAssignment(form: AssignmentForm) {
  const { rows } = await withFixtureClient(client => client.query<Assignment & {
    partialAmount: string | null; currentAmount: string; currency: string; openingBalance: string; balance: string;
  }>(`SELECT ga.id, ga.goal_id AS "goalId", ga.account_id AS "accountId", ga.assignment_type AS "assignmentType",
      ga.auto_update AS "autoUpdate", ga.partial_amount::text AS "partialAmount", g.current_amount::text AS "currentAmount",
      g.currency, a.initial_balance::text AS "openingBalance", a.balance::text AS balance
    FROM goal_account_assignments ga
    JOIN goals g ON g.id = ga.goal_id
    JOIN accounts a ON a.id = ga.account_id AND a.household_id = g.household_id
    WHERE ga.goal_id = $1 AND g.household_id = $2 AND ga.account_id = $3`,
  [form.goalId, form.householdId, form.accountId]));
  expect(rows).toHaveLength(1);
  return rows[0];
}

testWithMutants("a partial Goal Detail assignment saves only the entered amount", { corrupt: [PARTIAL] }, async page => {
  const accountName = "Synthetic FIN-09 partial cash", openingBalance = "450.00";
  const form = await openAssignmentForm(page, accountName, openingBalance);
  await selectRadixOption(page, form.type, "Partial");
  await expect(form.amount).toBeEnabled();
  await expect(form.amount).toHaveValue("");
  await expect(form.assign).toBeDisabled();
  expect(form.assignmentStatuses).toEqual([]);

  await form.amount.fill(PARTIAL_AMOUNT);
  const submitted = await submitAssignment(page, form, PARTIAL);
  const saved = await getAssignment(page, form);
  const stored = await storedAssignment(form);
  // The default MoneyDto mutator adds 1.00. Both amounts fit the cash account.
  await readBack(PARTIAL, moneyValue(PARTIAL_AMOUNT, CURRENCY), {
    api: async () => responseValue(saved.partialAmount, "partialAmount"),
    assignment: async () => stored.partialAmount === null ? "null" : moneyValue(stored.partialAmount, stored.currency),
    goal: async () => moneyValue(stored.currentAmount, stored.currency),
  });
  const expected = { id: submitted.id, goalId: form.goalId, accountId: form.accountId,
    assignmentType: "partial_balance", autoUpdate: false };
  expect(submitted.request.postDataJSON()).toEqual({ accountId: form.accountId, assignmentType: "partial_balance",
    partialAmount: { amount: PARTIAL_AMOUNT, currency: CURRENCY }, autoUpdate: false });
  expect(saved).toMatchObject(expected);
  expect(stored).toEqual({ ...expected, partialAmount: PARTIAL_AMOUNT, currentAmount: PARTIAL_AMOUNT,
    currency: CURRENCY, openingBalance, balance: openingBalance });
  await expect(form.panel.getByText(accountName, { exact: true })).toBeVisible();
  await expect(form.panel.getByText(new RegExp(`^Partial: ${kwacha(PARTIAL_AMOUNT)}$`))).toBeVisible();
  expect(form.assignmentStatuses).toEqual([201]);
});

test("the default Full balance Goal Detail assignment uses the entire account and enables auto sync", async ({ page }) => {
  const accountName = "Synthetic FIN-09 full cash", openingBalance = "725.25";
  const form = await openAssignmentForm(page, accountName, openingBalance);
  const submitted = await submitAssignment(page, form, FULL);
  const expected = { id: submitted.id, goalId: form.goalId, accountId: form.accountId,
    assignmentType: "full_balance", autoUpdate: true, partialAmount: null };
  expect(submitted.request.postDataJSON()).toEqual({ accountId: form.accountId, assignmentType: "full_balance",
    partialAmount: null, autoUpdate: true });
  expect(await getAssignment(page, form)).toMatchObject(expected);
  expect(await storedAssignment(form)).toEqual({ ...expected, currentAmount: openingBalance,
    currency: CURRENCY, openingBalance, balance: openingBalance });
  await expect(form.panel.getByText(accountName, { exact: true })).toBeVisible();
  await expect(form.panel.getByText("Full balance | Auto sync", { exact: true })).toBeVisible();
  expect(form.assignmentStatuses).toEqual([201]);
});
