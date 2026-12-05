import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const PRESETS_PATH = "/api/filter-presets";
const SEARCH = "new37 groceries";
const SAVE_PRESET: SubmitStep = {
  name: "transactions-preset-search",
  method: "POST",
  path: PRESETS_PATH,
  bindField: "name",
  corruptField: "filters.search",
  // The empty search drops this filter while leaving the write valid.
  corruptWith: () => "",
};

interface Preset {
  id: string;
  householdId: string;
  userId: string;
  name: string;
  context: string;
  filters: Record<string, unknown>;
  isDefault: boolean;
  isShared: boolean;
}

async function signedPresets(page: Page): Promise<Preset[]> {
  const response = await page.request.get(`${PRESETS_PATH}?context=transactions`, {
    headers: { "Cache-Control": "no-cache" },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(200);
  const { success, data } = await response.json() as { success: boolean; data: Preset[] };
  expect(success).toBe(true);
  return data;
}

testWithMutants("saves and deletes a Transactions filter preset through the signed browser", { corrupt: [SAVE_PRESET] }, async (page) => {
  const fixture = await createCompletionFixture();
  const name = `NEW37 groceries ${randomUUID()}`;
  const scope = { householdId: fixture.householdId, userId: fixture.userId, context: "transactions", isDefault: false, isShared: false };
  const sibling = { ...scope, id: randomUUID(), name: "NEW37 income control", filters: { type: "income" } };
  await withFixtureClient((client) => client.query(`INSERT INTO filter_presets (id, household_id, user_id, name, context, filters)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
  [sibling.id, sibling.householdId, sibling.userId, sibling.name, sibling.context, JSON.stringify(sibling.filters)]));

  await signInAs(page, fixture);
  await page.goto("/transactions");
  const before = await signedPresets(page);
  expect(before).toMatchObject([sibling]);

  await page.getByRole("textbox", { name: "Search transactions", exact: true }).fill(SEARCH);
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === SEARCH);
  await page.getByRole("button", { name: /^Filters\b/ }).click();
  await page.getByRole("tablist", { name: "Filter categories", exact: true }).getByRole("tab", { name: "Type", exact: true }).click();
  await page.getByRole("checkbox", { name: "Expense", exact: true }).check();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === SEARCH && url.searchParams.get("type") === "expense");

  const presets = page.getByRole("button", { name: "Filter presets", exact: true });
  await presets.click();
  await page.getByRole("menuitem", { name: "Save current filters", exact: true }).click();
  const save = page.getByRole("dialog", { name: "Save Filter Preset", exact: true });
  await save.getByRole("textbox", { name: "Preset Name", exact: true }).fill(name);
  const created = await submitStep(page, SAVE_PRESET, () => save.getByRole("button", { name: "Save Preset", exact: true }).click(), { bound: name });
  expect(created.status()).toBe(201);
  const { success, data: saved } = await created.json() as { success: boolean; data: Preset };
  expect(success).toBe(true);
  expect(saved.id).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);

  const afterSave = await signedPresets(page);
  const persisted = afterSave.find((preset) => preset.id === saved.id);
  // Compare the field by returned ID even when its value is absent from the filter state.
  await readBack(SAVE_PRESET, SEARCH, {
    created: async () => responseValue(saved.filters.search, "created search"),
    "fresh signed list": async () => responseValue(persisted?.filters.search, "persisted search"),
    db: () => storedValue("SELECT filters->>'search' AS value FROM filter_presets WHERE id=$1 AND household_id=$2 AND user_id=$3",
      [saved.id, fixture.householdId, fixture.userId]),
  });
  expect(saved).toMatchObject({ ...scope, name });
  expect(saved.filters).toEqual({
    search: SEARCH, type: "expense", accountId: null, categoryId: null, tagIds: [],
    startDate: null, endDate: null, amountMin: null, amountMax: null, reviewed: "all", owner: "all",
  });
  expect(afterSave).toHaveLength(2);
  expect(persisted).toEqual(saved);
  expect(afterSave.find((preset) => preset.id === sibling.id)).toEqual(before[0]);
  await expect(save).toBeHidden();

  await presets.click();
  await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Manage presets", exact: true }).click();
  const manage = page.getByRole("dialog", { name: "Manage Filter Presets", exact: true });
  const list = manage.getByRole("list", { name: "Saved presets", exact: true });
  const target = list.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
  const retained = list.getByText(sibling.name, { exact: true });
  await expect(target).toBeVisible();
  await expect(retained).toBeVisible();
  const documentTime = await page.evaluate(() => performance.timeOrigin);
  const deleted = await submitStep(page, { name: "delete-transactions-preset", method: "DELETE", path: `${PRESETS_PATH}/${saved.id}` },
    () => target.getByRole("button", { name: `Delete preset ${name}`, exact: true }).click());
  expect(deleted.status()).toBe(204);
  expect(deleted.request().postData()).toBeNull();
  await expect(target).toHaveCount(0);
  await expect(retained).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentTime);

  expect(await signedPresets(page)).toEqual(before);
});
