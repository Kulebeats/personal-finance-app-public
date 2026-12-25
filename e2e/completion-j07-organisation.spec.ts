import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const UUID = "[0-9a-f-]+";
/** Its corrupt mutant merges into the bystander merchant instead of the chosen one. */
const MERGE: SubmitStep = {
  name: "merchant-merge", method: "POST", path: new RegExp(`^/api/merchants/${UUID}/merge$`), corruptField: "targetMerchantId",
};
const UNDO: SubmitStep = { name: "merchant-merge-undo", method: "POST", path: new RegExp(`^/api/merchants/merge/${UUID}/undo$`) };
const RESTORE: SubmitStep = { name: "merchant-restore", method: "PUT", path: new RegExp(`^/api/merchants/${UUID}$`) };
/** Its corrupt mutant saves and applies the rule with the household's other category. */
const RULE: SubmitStep = { name: "rule-apply-to-past", method: "POST", path: "/api/rules", corruptField: "actions.0.value" };

const SOURCE = "Synthetic Juniper Kiosk";
const TARGET = "Synthetic Juniper Market";
const BYSTANDER = "Synthetic Cobalt Stores";
const ARCHIVED = "Synthetic Amber Depot";

async function seedAccount(fixture: CompletionFixture): Promise<string> {
  const accountId = randomUUID();
  await withFixtureClient((client) => client.query(`INSERT INTO accounts
    (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
    VALUES ($1, $2, NULL, 'J07 checking', 'checking', 'ZMW', 1000, 1000, false)`, [accountId, fixture.householdId]));
  return accountId;
}

async function seedMerchant(fixture: CompletionFixture, name: string, isActive = true): Promise<string> {
  const id = randomUUID();
  await withFixtureClient((client) => client.query(
    "INSERT INTO merchants (id, household_id, name, is_active) VALUES ($1, $2, $3, $4)", [id, fixture.householdId, name, isActive]));
  return id;
}

async function seedExpense(fixture: CompletionFixture, accountId: string, name: string, amount: string, merchantId: string | null) {
  const id = randomUUID();
  await withFixtureClient((client) => client.query(`INSERT INTO transactions
    (id, household_id, account_id, owner_user_id, date, currency, type, status, is_pending, is_private, merchant_id, name, amount)
    VALUES ($1, $2, $3, NULL, '2026-10-06', 'ZMW', 'expense', 'cleared', false, false, $4, $5, $6)`,
  [id, fixture.householdId, accountId, merchantId, name, amount]));
  return id;
}

/** One field of a transaction as GET /api/transactions/:id serves it; "none" when it is not set. */
async function servedField(page: Page, fixture: CompletionFixture, id: string, field: "merchantId" | "categoryId") {
  const response = await page.request.get(`/api/transactions/${id}`, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(response.status()).toBe(200);
  const { data } = await response.json() as { data: Record<string, unknown> };
  return responseValue(data[field] ?? "none", field);
}

const storedMerchant = (id: string) => storedValue(
  "SELECT coalesce(merchant_id::text, 'none') AS value FROM transactions WHERE id = $1", [id]);
const storedCategory = (id: string) => storedValue(
  "SELECT coalesce(category_id::text, 'none') AS value FROM transactions WHERE id = $1", [id]);

testWithMutants("a merchant merge is undone after an edit, and an archived merchant is restored", {
  corrupt: [MERGE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = await seedAccount(fixture);
  const sourceId = await seedMerchant(fixture, SOURCE);
  const targetId = await seedMerchant(fixture, TARGET);
  const bystanderId = await seedMerchant(fixture, BYSTANDER);
  const archivedId = await seedMerchant(fixture, ARCHIVED, false);
  const kept = await seedExpense(fixture, accountId, "J07 kept", "10.00", sourceId);
  const edited = await seedExpense(fixture, accountId, "J07 edited", "20.00", sourceId);
  await seedExpense(fixture, accountId, "J07 target", "30.00", targetId);

  await signInAs(page, fixture);
  await page.goto("/settings/merchants");
  const row = (name: string, count: number) => page.getByRole("listitem", {
    name: `${name} - ${count} transactions. Press Enter for details, E to edit, M to merge.`, exact: true });
  await row(SOURCE, 2).hover();
  await page.getByRole("button", { name: `Merge ${SOURCE} with another merchant`, exact: true }).click();
  await selectRadixOption(page, page.getByRole("combobox", { name: "Target merchant", exact: true }), TARGET);
  const merged = await submitStep(page, { ...MERGE, corruptWith: (id) => (id === targetId ? bystanderId : undefined) },
    () => page.getByRole("button", { name: "Merge", exact: true }).click());
  expect(merged.status()).toBe(200);
  await readBack(MERGE, targetId, {
    api: () => servedField(page, fixture, kept, "merchantId"),
    database: () => storedMerchant(kept),
  });
  expect(await storedMerchant(edited)).toBe(targetId);
  await expect(page.getByText("Moved 2 transactions.", { exact: true })).toBeVisible();
  await expect(row(TARGET, 3)).toBeVisible();
  await expect(page.getByRole("listitem", { name: new RegExp(`^${SOURCE} - `) })).toHaveCount(0);

  // One moved transaction is put on another merchant before the undo; it stays there.
  await withFixtureClient((client) => client.query("UPDATE transactions SET merchant_id = $1 WHERE id = $2", [bystanderId, edited]));
  const undone = await submitStep(page, UNDO,
    () => page.getByRole("button", { name: `Undo merge of ${SOURCE} into ${TARGET}`, exact: true }).click());
  expect(undone.status()).toBe(200);
  await expect(page.getByText("Moved back 1 transaction. Left 1 transaction changed since the merge.", { exact: true })).toBeVisible();
  await expect(page.getByText("Undone", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Undo merge of / })).toHaveCount(0);
  await expect(row(SOURCE, 1)).toBeVisible();
  await expect(row(TARGET, 1)).toBeVisible();
  expect(await storedMerchant(kept)).toBe(sourceId);
  expect(await storedMerchant(edited)).toBe(bystanderId);

  await page.getByRole("button", { name: "Show archived merchants", exact: true }).click();
  const archived = page.getByRole("region", { name: "Archived merchants", exact: true });
  const restored = await submitStep(page, RESTORE,
    () => archived.getByRole("button", { name: `Restore ${ARCHIVED}`, exact: true }).click());
  expect(restored.status()).toBe(200);
  await expect(archived.getByText("No archived merchants.", { exact: true })).toBeVisible();
  await expect(row(ARCHIVED, 0)).toBeVisible();
  expect(await storedValue("SELECT is_active::text AS value FROM merchants WHERE id = $1", [archivedId])).toBe("true");
});

testWithMutants("a rule is previewed without changes, then applied only to the past transactions it matches", {
  corrupt: [RULE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = await seedAccount(fixture);
  const matching = await seedExpense(fixture, accountId, "J07 Raven lunch", "45.50", null);
  const other = await seedExpense(fixture, accountId, "J07 Cobalt taxi", "12.00", null);
  // Another rule matches the second row; applying the new rule must not run it there.
  await withFixtureClient((client) => client.query(`INSERT INTO rules
    (household_id, name, conditions, condition_logic, actions, enabled, priority)
    VALUES ($1, 'J07 taxi rule', $2::jsonb, 'all', $3::jsonb, true, 0)`, [fixture.householdId,
    JSON.stringify([{ type: "merchant_name", operator: "contains", value: "Cobalt taxi", enabled: true }]),
    JSON.stringify([{ type: "categorize", value: fixture.expenseCategoryId, enabled: true }])]));

  await signInAs(page, fixture);
  await page.goto("/settings/rules");
  await page.getByRole("button", { name: "New Rule (Editor)", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "New Rule", exact: true });
  await editor.getByLabel(/rule name/i).fill("J07 lunch rule");
  await editor.getByPlaceholder("Enter value...", { exact: true }).fill("Raven lunch");
  await selectRadixOption(page, editor.getByRole("combobox", { name: "Category for action 1", exact: true }), "Golden Expense");
  await editor.getByRole("switch", { name: "Apply this rule to existing transactions", exact: true }).click();

  await editor.getByRole("tab", { name: /^Preview changes/ }).click();
  await expect(editor.getByText("Found 1 matching transaction", { exact: true })).toBeVisible();
  const matches = editor.getByRole("region", { name: "Matching transactions list", exact: true });
  await expect(matches.getByText("J07 Raven lunch", { exact: true })).toBeVisible();
  await expect(matches.getByText(new RegExp(`^-${kwacha("45.50")}$`))).toBeVisible();
  expect(await storedCategory(matching)).toBe("none");

  const saved = await submitStep(page, { ...RULE,
    corruptWith: (id) => (id === fixture.expenseCategoryId ? fixture.incomeCategoryId : undefined) },
  () => editor.getByRole("button", { name: "Create Rule", exact: true }).click());
  expect(saved.status()).toBe(201);
  await readBack(RULE, fixture.expenseCategoryId, {
    api: () => servedField(page, fixture, matching, "categoryId"),
    database: () => storedCategory(matching),
  });
  await expect(page.getByText("Applied to 1 past transaction.", { exact: true })).toBeVisible();
  await expect(editor).toBeHidden();
  expect(await storedCategory(other)).toBe("none");
});
