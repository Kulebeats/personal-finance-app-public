import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const CATEGORIZE: SubmitStep = { name: "bulk-category", method: "PUT", path: "/api/transactions/bulk-category", corruptField: "categoryId" };
const TAG: SubmitStep = { name: "bulk-tags", method: "PUT", path: "/api/transactions/bulk-tags", corruptField: "tagIds.0" };
const REVIEW: SubmitStep = { name: "bulk-review", method: "PUT", path: "/api/transactions/bulk-review", corruptField: "reviewed" };
/** Its corrupt mutant deletes the row that was never selected. */
const DELETE: SubmitStep = { name: "bulk-delete", method: "DELETE", path: "/api/transactions/bulk", corruptField: "transactionIds.0" };

const TOUCH_PX = 44;
const FIRST = "Bulk lunch", SECOND = "Bulk taxi", BYSTANDER = "Bulk rent";

async function seed(fixture: CompletionFixture) {
  const accountId = randomUUID();
  const ids = { first: randomUUID(), second: randomUUID(), bystander: randomUUID() };
  const tags = { chosen: randomUUID(), other: randomUUID() };
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO accounts
      (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
      VALUES ($1, $2, NULL, 'Bulk checking', 'checking', 'ZMW', 1000, 940, false)`, [accountId, fixture.householdId]);
    for (const [id, name] of [[ids.first, FIRST], [ids.second, SECOND], [ids.bystander, BYSTANDER]]) {
      await client.query(`INSERT INTO transactions
        (id, household_id, account_id, owner_user_id, date, currency, type, status, is_pending, is_private, name, amount,
         posted_balance_delta, posted_account_is_asset, posting_mode)
        VALUES ($1, $2, $3, NULL, current_date, 'ZMW', 'expense', 'cleared', false, false, $4, 20, -20, true, 'posted')`,
      [id, fixture.householdId, accountId, name]);
    }
    await client.query("INSERT INTO tags (id, household_id, name) VALUES ($1, $3, 'Bulk work'), ($2, $3, 'Bulk home')",
      [tags.chosen, tags.other, fixture.householdId]);
  });
  return { accountId, ids, tags };
}

/** A transaction as GET /api/transactions/:id serves it, or null once it is gone. */
async function served(page: Page, fixture: CompletionFixture, id: string) {
  const response = await page.request.get(`/api/transactions/${id}`, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  if (response.status() === 404) return null;
  expect(response.status()).toBe(200);
  return (await response.json() as { data: { categoryId?: string; reviewedAt?: string | null } }).data;
}

/** The transaction's tag ids as its detail view reads them. */
async function servedTags(page: Page, fixture: CompletionFixture, id: string) {
  const response = await page.request.get(`/api/tags/transaction/${id}`, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(response.status()).toBe(200);
  return (await response.json() as { data: { id: string }[] }).data.map((tag) => tag.id).join(",") || "none";
}

const column = (expression: string, id: string) =>
  storedValue(`SELECT ${expression} AS value FROM transactions t WHERE id = $1`, [id]);
const storedCategory = (id: string) => column("coalesce(category_id::text, 'none')", id);
const storedReviewed = (id: string) => column("(reviewed_at IS NOT NULL)::text", id);
const storedTags = (id: string) => column(
  "coalesce((SELECT string_agg(tag_id::text, ',') FROM transaction_tags WHERE transaction_id = t.id), 'none')", id);

testWithMutants("transactions picked by hand are categorized, tagged, reviewed and deleted together", {
  corrupt: [CATEGORIZE, TAG, REVIEW, DELETE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const { accountId, ids, tags } = await seed(fixture);
  const all = Object.values(ids);
  await signInAs(page, fixture);
  await page.goto("/transactions");

  const box = (name: string) => page.getByRole("checkbox", { name: `Select ${name}`, exact: true });
  const toolbar = page.getByRole("toolbar", { name: "Selected transactions", exact: true });
  const action = (name: string) => toolbar.getByRole("button", { name, exact: true });
  const pick = async (...names: string[]) => {
    await page.getByRole("button", { name: "Select transactions", exact: true }).click();
    for (const name of names) await box(name).check();
    await expect(toolbar.getByText(`${names.length} selected`, { exact: true })).toBeVisible();
  };
  await expect(page.getByRole("button", { name: new RegExp(`^View ${FIRST}`) })).toBeVisible();
  await expect(box(FIRST)).toHaveCount(0);

  await pick(FIRST, SECOND);
  await action("Categorize").click();
  const categories = page.getByRole("dialog", { name: "Bulk Categorize", exact: true });
  await selectRadixOption(page, categories.getByRole("combobox", { name: "Category", exact: true }), "Golden Expense");
  expect((await submitStep(page, { ...CATEGORIZE,
    corruptWith: (id) => (id === fixture.expenseCategoryId ? fixture.incomeCategoryId : undefined) },
  () => categories.getByRole("button", { name: "Apply Category", exact: true }).click())).status()).toBe(200);
  await readBack(CATEGORIZE, fixture.expenseCategoryId, {
    api: async () => responseValue((await served(page, fixture, ids.first))?.categoryId ?? "none", "categoryId"),
    database: () => storedCategory(ids.second),
  });
  await expect(page.getByText("2 transactions categorized", { exact: true })).toBeVisible();
  await expect(categories).toBeHidden();
  await expect(toolbar).toBeHidden();
  await expect(box(FIRST)).toHaveCount(0);

  // Open the details once first: they must not keep showing the tags read before the bulk change.
  const details = page.getByRole("dialog", { name: "Transaction details", exact: true });
  const chosenTag = details.getByRole("button", { name: "Remove tag Bulk work", exact: true });
  const openDetails = async () => {
    await page.getByRole("button", { name: new RegExp(`^View ${FIRST}`) }).click();
    await expect(details.getByRole("textbox", { name: "Add tag", exact: true })).toBeVisible();
  };
  const untagged = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/tags/transaction/${ids.first}`);
  await openDetails();
  expect((await untagged).status()).toBe(200);
  await expect(chosenTag).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();

  await pick(FIRST, SECOND);
  await action("Tag").click();
  const tagging = page.getByRole("dialog", { name: "Bulk Add Tags", exact: true });
  await tagging.getByRole("checkbox", { name: "Bulk work", exact: true }).check();
  expect((await submitStep(page, { ...TAG, corruptWith: (id) => (id === tags.chosen ? tags.other : undefined) },
    () => tagging.getByRole("button", { name: "Add Tags", exact: true }).click())).status()).toBe(200);
  await readBack(TAG, tags.chosen, {
    api: () => servedTags(page, fixture, ids.first),
    database: () => storedTags(ids.second),
  });
  await expect(tagging).toBeHidden();
  await openDetails();
  await expect(chosenTag).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();

  await pick(FIRST, SECOND);
  expect((await submitStep(page, REVIEW, () => action("Review").click())).status()).toBe(200);
  await readBack(REVIEW, "true", {
    api: async () => String(!!(await served(page, fixture, ids.first))?.reviewedAt),
    database: () => storedReviewed(ids.second),
  });
  await expect(toolbar).toBeHidden();

  // The row that was never picked is exactly as it was seeded.
  expect([await storedCategory(ids.bystander), await storedTags(ids.bystander), await storedReviewed(ids.bystander)])
    .toEqual(["none", "none", "false"]);

  await pick(FIRST);
  await action("Delete").click();
  const confirm = page.getByRole("alertdialog", { name: "Delete 1 transaction?", exact: true });
  expect((await submitStep(page, { ...DELETE, corruptWith: (id) => (id === ids.first ? ids.bystander : undefined) },
    () => confirm.getByRole("button", { name: "Delete 1 transaction", exact: true }).click())).status()).toBe(200);
  await readBack(DELETE, ids.first, {
    api: async () => {
      const rows = await Promise.all(all.map(async (id) => ({ id, row: await served(page, fixture, id) })));
      return rows.filter(({ row }) => row === null).map(({ id }) => id).join(",") || "none";
    },
    database: () => storedValue(`SELECT coalesce(string_agg(id::text, ','), 'none') AS value
      FROM unnest($1::uuid[]) AS id WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id = id.id AND t.deleted_at IS NULL)`, [all]),
  });
  await expect(page.getByText("1 of 1 deletion request confirmed", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(`^View ${FIRST}`) })).toHaveCount(0);

  // Three 20.00 expenses left 940.00; deleting one gives its money back.
  expect(await storedValue("SELECT balance::text AS value FROM accounts WHERE id = $1", [accountId])).toBe("960.00");

  // Each bulk write leaves one audit row per transaction it changed; adding tags is a LINK.
  const audit = (id: string) => storedValue(`SELECT coalesce(string_agg(action, ',' ORDER BY created_at, id), 'none') AS value
    FROM audit_logs WHERE entity_type = 'transaction' AND entity_id = $1`, [id]);
  expect([await audit(ids.first), await audit(ids.second), await audit(ids.bystander)])
    .toEqual(["UPDATE,LINK,UPDATE,DELETE", "UPDATE,LINK,UPDATE", "none"]);

  // A phone has no Ctrl+A: picking a row and the whole toolbar work by touch on the narrowest screen.
  await page.setViewportSize({ width: 320, height: 812 });
  await pick(SECOND);
  const touchTargets = [page.locator("label").filter({ has: box(SECOND) }),
    ...["Categorize", "Tag", "Review", "Delete", "Clear selection"].map(action)];
  for (const target of touchTargets) {
    const area = await target.boundingBox();
    if (!area) throw new Error("a bulk control is not on the screen");
    expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(TOUCH_PX);
    expect(area.x).toBeGreaterThanOrEqual(0);
    expect(area.x + area.width).toBeLessThanOrEqual(320);
  }
  await page.getByRole("button", { name: "Done selecting transactions", exact: true }).click();
  await expect(toolbar).toBeHidden();
});
