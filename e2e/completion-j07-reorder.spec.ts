import type { Locator, Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const PHONE = { width: 375, height: 812 };
const TOUCH_SIZE = 44;

/** An archived category the screen does not list, so its id is never in the order the screen sends. */
let archivedId = "";
const REORDER_CATEGORIES: SubmitStep = {
  name: "category-order", method: "PUT", path: "/api/categories/reorder", corruptField: "categoryIds.0",
  corruptWith: () => archivedId,
};
const REORDER_RULES: SubmitStep = { name: "rule-order", method: "PUT", path: "/api/rules/reorder" };

async function served<T>(page: Page, fixture: CompletionFixture, path: string): Promise<T> {
  const response = await page.request.get(path, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(response.status()).toBe(200);
  return (await response.json() as { data: T }).data;
}

/** One audited order change by this member, for each accepted write. */
const auditedOrders = (fixture: CompletionFixture, entityType: string) => storedValue(
  "SELECT count(*)::text AS value FROM audit_logs WHERE household_id = $1 AND user_id = $2 AND entity_type = $3 AND action = 'UPDATE'",
  [fixture.householdId, fixture.userId, entityType]);

async function expectTouchSize(control: Locator) {
  await expect(control).toBeVisible();
  const box = await control.boundingBox();
  expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(TOUCH_SIZE);
}

testWithMutants("a category moved with the keyboard keeps its new place, and a hidden archived one keeps its own", {
  corrupt: [REORDER_CATEGORIES],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const seeded = await withFixtureClient(async (client) => {
    const { rows: [group] } = await client.query<{ id: string }>(`INSERT INTO category_groups
      (household_id, name, type, display_order) VALUES ($1, 'J07 Home', 'expenses', 5) RETURNING id`, [fixture.householdId]);
    const { rows } = await client.query<{ id: string; name: string }>(`INSERT INTO categories
      (household_id, group_id, name, display_order, is_archived)
      VALUES ($1, $2, 'J07 Rent', 0, false), ($1, $2, 'J07 Water', 1, false),
             ($1, $2, 'J07 Old lease', 2, true), ($1, $2, 'J07 Repairs', 3, false) RETURNING id, name`,
    [fixture.householdId, group.id]);
    return { groupId: group.id, ids: Object.fromEntries(rows.map(({ id, name }) => [name, id])) };
  });
  archivedId = seeded.ids["J07 Old lease"];

  await signInAs(page, fixture);
  await page.goto("/settings/organization/categories");
  const handles = page.getByRole("button", { name: /^Reorder J07 / });
  const shownOrder = () => handles.evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
  await expect.poll(shownOrder).toEqual(["Reorder J07 Rent", "Reorder J07 Water", "Reorder J07 Repairs"]);

  // Space picks the category up, an arrow key moves it, and Space drops it.
  const water = page.getByRole("button", { name: "Reorder J07 Water", exact: true });
  const waterId = seeded.ids["J07 Water"], rentId = seeded.ids["J07 Rent"];
  const isOver = (id: string) => expect(page.getByText(`Draggable item ${waterId} was moved over droppable area ${id}`)).toBeAttached();
  await water.focus();
  // Focus scrolls the page smoothly, and a category picked up before it stops is carried along.
  const scrolled = () => page.locator("[data-main-scroll]").evaluate((main) => main.scrollTop);
  await expect.poll(async () => {
    const before = await scrolled();
    await page.waitForTimeout(150);
    return await scrolled() - before;
  }).toBe(0);
  await page.keyboard.press("Space");
  await expect(water).toHaveAttribute("aria-pressed", "true");
  await isOver(waterId);
  await page.keyboard.press("ArrowUp");
  await isOver(rentId);
  expect((await submitStep(page, REORDER_CATEGORIES, () => page.keyboard.press("Space"))).status()).toBe(204);

  await readBack(REORDER_CATEGORIES, waterId, {
    database: () => storedValue("SELECT id::text AS value FROM categories WHERE group_id = $1 ORDER BY display_order, id LIMIT 1", [seeded.groupId]),
    api: async () => {
      const { categories } = await served<{ categories: { id: string; groupId: string; displayOrder: number }[] }>(
        page, fixture, "/api/categories?includeArchived=true");
      const [first] = categories.filter(({ groupId }) => groupId === seeded.groupId).sort((a, b) => a.displayOrder - b.displayOrder);
      return first.id;
    },
  });
  expect(await storedValue(
    "SELECT string_agg(name || ' ' || display_order, ', ' ORDER BY display_order, id) AS value FROM categories WHERE group_id = $1",
    [seeded.groupId])).toBe("J07 Water 0, J07 Rent 1, J07 Old lease 2, J07 Repairs 3");
  expect(await auditedOrders(fixture, "category_order")).toBe("1");

  await page.reload();
  await expect.poll(shownOrder).toEqual(["Reorder J07 Water", "Reorder J07 Rent", "Reorder J07 Repairs"]);

  await page.setViewportSize(PHONE);
  await expectTouchSize(water);
});

testWithMutants("rules move up and down one place, and among the rules a search shows", {}, async (page) => {
  const fixture = await createCompletionFixture();
  await withFixtureClient(async (client) => {
    for (const [priority, name] of ["J07 bus", "J07 fuel", "J07 fuel card"].entries()) {
      await client.query(`INSERT INTO rules (household_id, name, conditions, condition_logic, actions, enabled, priority)
        VALUES ($1, $2, $3::jsonb, 'all', $4::jsonb, true, $5)`, [fixture.householdId, name,
        JSON.stringify([{ type: "merchant_name", operator: "contains", value: "Copper", enabled: true }]),
        JSON.stringify([{ type: "categorize", value: fixture.expenseCategoryId, enabled: true }]), priority]);
    }
  });

  await signInAs(page, fixture);
  await page.goto("/settings/rules");
  const names = page.getByRole("heading", { name: /^J07 / });
  const move = (name: string, direction: "up" | "down") => page.getByRole("heading", { name, exact: true })
    .locator("xpath=ancestor::div[.//button[@aria-label='Move rule up']][1]")
    .getByRole("button", { name: `Move rule ${direction}`, exact: true });
  const expectOrder = async (expected: string[]) => {
    await expect(names).toHaveText(expected);
    expect(await storedValue("SELECT string_agg(name, ', ' ORDER BY priority, id) AS value FROM rules WHERE household_id = $1",
      [fixture.householdId])).toBe(expected.join(", "));
    const { rules } = await served<{ rules: { name: string }[] }>(page, fixture, "/api/rules");
    expect(rules.map(({ name }) => name)).toEqual(expected);
  };
  await expect(names).toHaveText(["J07 bus", "J07 fuel", "J07 fuel card"]);
  await expect(move("J07 bus", "up")).toBeDisabled();
  await expect(move("J07 fuel card", "down")).toBeDisabled();

  expect((await submitStep(page, REORDER_RULES, () => move("J07 bus", "down").click())).status()).toBe(200);
  await expectOrder(["J07 fuel", "J07 bus", "J07 fuel card"]);

  // With a search on, "up" swaps with the previous rule shown; the hidden rule between them stays in the middle.
  const search = page.getByLabel("Search rules", { exact: true });
  await search.fill("fuel");
  await expect(names).toHaveText(["J07 fuel", "J07 fuel card"]);
  expect((await submitStep(page, REORDER_RULES, () => move("J07 fuel card", "up").click())).status()).toBe(200);
  await expect(names).toHaveText(["J07 fuel card", "J07 fuel"]);
  await search.fill("");
  await expectOrder(["J07 fuel card", "J07 bus", "J07 fuel"]);

  await page.reload();
  await expectOrder(["J07 fuel card", "J07 bus", "J07 fuel"]);
  expect(await auditedOrders(fixture, "rule_order")).toBe("2");

  await page.setViewportSize(PHONE);
  for (const direction of ["up", "down"] as const) await expectTouchSize(move("J07 fuel card", direction));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
