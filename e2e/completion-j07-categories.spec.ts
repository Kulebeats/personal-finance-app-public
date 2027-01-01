import type { Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitForData, submitStep, type SubmitStep } from "./utils/submit";

const UUID = "[0-9a-f-]+";
const GROUP_PATH = new RegExp(`^/api/categories/groups/${UUID}$`);
const CATEGORY_PATH = new RegExp(`^/api/categories/${UUID}$`);
const CREATE_GROUP: SubmitStep = { name: "category-group", method: "POST", path: "/api/categories/groups", corruptField: "name" };
const CREATE: SubmitStep = { name: "category", method: "POST", path: "/api/categories", corruptField: "name" };
const RENAME: SubmitStep = { name: "category-rename", method: "PUT", path: CATEGORY_PATH, corruptField: "name" };
const RESTORE: SubmitStep = { name: "category-restore", method: "PUT", path: CATEGORY_PATH };
const ARCHIVE: SubmitStep = { name: "category-archive", method: "DELETE", path: CATEGORY_PATH };
const ARCHIVE_GROUP: SubmitStep = { name: "category-group-archive", method: "DELETE", path: GROUP_PATH };
const RESTORE_GROUP: SubmitStep = {
  name: "category-group-restore", method: "PUT", path: new RegExp(`^/api/categories/groups/${UUID}/restore$`),
};

const GROUP = "J07 Transport";
const FIRST_NAME = "J07 Bus fares";
const NEW_NAME = "J07 Bus and taxi";
/** The fixture's own expense category, so a second one by this name is refused. */
const TAKEN = "Golden Expense";

/** One category or group's name as GET /api/categories serves it. */
async function servedName(page: Page, fixture: CompletionFixture, list: "categories" | "groups", id: string) {
  const response = await page.request.get("/api/categories?includeArchived=true", {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(response.status()).toBe(200);
  const { data } = await response.json() as { data: Record<typeof list, { id: string; name: string }[]> };
  return responseValue(data[list].find((row) => row.id === id)?.name, "name");
}

const stored = (table: "categories" | "category_groups", column: "name" | "is_archived", id: string) =>
  storedValue(`SELECT ${column}::text AS value FROM ${table} WHERE id = $1`, [id]);

const auditActions = (id: string) => withFixtureClient(async (client) => (await client.query<{ action: string }>(
  "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at, id", [id])).rows.map((row) => row.action));

testWithMutants("a category group and category are created, renamed, archived and restored in Settings", {
  corrupt: [CREATE_GROUP, CREATE, RENAME],
}, async (page) => {
  const fixture = await createCompletionFixture();
  await signInAs(page, fixture);
  await page.goto("/settings/organization/categories");
  const showArchived = page.getByRole("switch", { name: "Show archived categories", exact: true });
  const save = (dialog: string) => page.getByRole("dialog", { name: dialog, exact: true }).getByRole("button", { name: "Save", exact: true });

  // Income, Expenses and Transfers each have the button, in that order.
  await page.getByRole("button", { name: "Create group", exact: true }).nth(1).click();
  await page.getByRole("dialog", { name: "Add Group", exact: true }).getByLabel("Name", { exact: true }).fill(GROUP);
  const { group } = await submitForData<{ group: { id: string } }>(page, CREATE_GROUP, () => save("Add Group").click());
  await readBack(CREATE_GROUP, GROUP, {
    api: () => servedName(page, fixture, "groups", group.id),
    database: () => stored("category_groups", "name", group.id),
  });
  const heading = page.getByRole("heading", { name: GROUP, exact: true });
  await expect(heading).toBeVisible();

  // A refused name leaves the form open with what was typed.
  await heading.locator("xpath=../../..").getByRole("button", { name: "Create Category", exact: true }).click();
  const adding = page.getByRole("dialog", { name: "Add Category", exact: true });
  const name = adding.getByLabel("Name", { exact: true });
  await name.fill(TAKEN);
  const refused = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/categories");
  await save("Add Category").click();
  expect((await refused).status()).toBe(409);
  await expect(page.getByText("Failed to create category", { exact: true })).toBeVisible();
  await expect(name).toHaveValue(TAKEN);

  await name.fill(FIRST_NAME);
  const { category } = await submitForData<{ category: { id: string; groupId: string } }>(page, CREATE, () => save("Add Category").click());
  await expect(adding).toBeHidden();
  await readBack(CREATE, FIRST_NAME, {
    api: () => servedName(page, fixture, "categories", category.id),
    database: () => stored("categories", "name", category.id),
  });
  expect(category.groupId).toBe(group.id);
  expect(await storedValue("SELECT count(*)::text AS value FROM categories WHERE household_id = $1", [fixture.householdId])).toBe("3");

  const editButton = (current: string) => page.getByRole("button", { name: `Edit ${current} category`, exact: true });
  const editing = page.getByRole("dialog", { name: "Edit Category", exact: true });
  await editButton(FIRST_NAME).click();
  await editing.getByLabel("Name", { exact: true }).fill(NEW_NAME);
  expect((await submitStep(page, RENAME, () => save("Edit Category").click())).status()).toBe(200);
  await readBack(RENAME, NEW_NAME, {
    api: () => servedName(page, fixture, "categories", category.id),
    database: () => stored("categories", "name", category.id),
  });
  await expect(editButton(FIRST_NAME)).toHaveCount(0);

  await editButton(NEW_NAME).click();
  expect((await submitStep(page, ARCHIVE, () => editing.getByRole("button", { name: "Delete", exact: true }).click())).status()).toBe(200);
  await expect(editButton(NEW_NAME)).toHaveCount(0);
  expect(await stored("categories", "is_archived", category.id)).toBe("true");

  await showArchived.click();
  await editButton(NEW_NAME).click();
  expect((await submitStep(page, RESTORE, () => editing.getByRole("button", { name: "Restore", exact: true }).click())).status()).toBe(200);
  await expect(editing).toBeHidden();
  await showArchived.click();
  await expect(editButton(NEW_NAME)).toBeVisible();
  expect(await stored("categories", "is_archived", category.id)).toBe("false");

  const editGroup = page.getByRole("button", { name: `Edit ${GROUP} group`, exact: true });
  const editingGroup = page.getByRole("dialog", { name: "Edit Group", exact: true });
  await editGroup.click();
  expect((await submitStep(page, ARCHIVE_GROUP, () => editingGroup.getByRole("button", { name: "Archive", exact: true }).click())).status()).toBe(200);
  await expect(heading).toHaveCount(0);
  expect(await stored("category_groups", "is_archived", group.id)).toBe("true");

  await showArchived.click();
  await editGroup.click();
  expect((await submitStep(page, RESTORE_GROUP, () => editingGroup.getByRole("button", { name: "Restore", exact: true }).click())).status()).toBe(200);
  await showArchived.click();
  await page.reload();
  await expect(heading).toBeVisible();
  await expect(editButton(NEW_NAME)).toBeVisible();
  expect(await stored("category_groups", "is_archived", group.id)).toBe("false");

  // A phone has no hover: both Edit buttons show there, at the 44 px touch size.
  await page.setViewportSize({ width: 375, height: 812 });
  for (const button of [editGroup, editButton(NEW_NAME)]) {
    await expect(button).toHaveCSS("opacity", "1");
    const box = await button.boundingBox();
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(44);
  }

  // One audit row per accepted write; the refused name left none.
  expect(await auditActions(category.id)).toEqual(["CREATE", "UPDATE", "DELETE", "UPDATE"]);
  expect(await auditActions(group.id)).toEqual(["CREATE", "DELETE", "RESTORE"]);
});
