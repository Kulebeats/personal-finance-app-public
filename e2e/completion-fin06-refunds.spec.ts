import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { kwacha, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

/** Its corrupt mutant links the refund to the other expense on offer. */
const LINK: SubmitStep = {
  name: "refund-link", method: "PUT", path: /^\/api\/transactions\/[0-9a-f-]+\/refund-of$/, corruptField: "originalTransactionId",
};
const UNLINK: SubmitStep = {
  name: "refund-unlink", method: "DELETE", path: /^\/api\/transactions\/[0-9a-f-]+\/refund-of\/[0-9a-f-]+$/,
};

const CATEGORY = "Golden Expense";
const SHOES = "Refund shoes", BOOTS = "Refund boots", SOCKS = "Refund socks", MONEY_BACK = "Shop money back";
const TOUCH_PX = 44, PHONE_WIDTH = 320;

/** Last month: 720.00 spent of a 1,000.00 limit, in three expenses. This month: 120.00 came back. */
async function seed(fixture: CompletionFixture) {
  const accountId = randomUUID();
  const ids = { shoes: randomUUID(), boots: randomUUID(), socks: randomUUID(), refund: randomUUID() };
  await withFixtureClient(async (client) => {
    const { rows: [{ start, today }] } = await client.query<{ start: string; today: string }>(`SELECT
      (date_trunc('month', now() AT TIME ZONE 'Africa/Lusaka') - interval '1 month')::date::text AS start,
      (now() AT TIME ZONE 'Africa/Lusaka')::date::text AS today`);
    await client.query("UPDATE households SET time_zone='Africa/Lusaka' WHERE id=$1", [fixture.householdId]);
    await client.query("UPDATE household_preferences SET budget_system='category' WHERE household_id=$1", [fixture.householdId]);
    await client.query("UPDATE categories SET include_in_budget=true WHERE id=$1 AND household_id=$2",
      [fixture.expenseCategoryId, fixture.householdId]);
    await client.query(`INSERT INTO budgets
      (household_id, name, category_id, amount, currency, period, rollover_enabled, created_at, updated_at, created_month, limit_since_month)
      VALUES ($1, $2, $3, 1000, 'ZMW', 'monthly', false, $4::date + interval '12 hours', $4::date + interval '12 hours', $4::date, $4::date)`,
    [fixture.householdId, CATEGORY, fixture.expenseCategoryId, start]);
    await client.query(`INSERT INTO accounts
      (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
      VALUES ($1, $2, NULL, 'Refund checking', 'checking', 'ZMW', 2000, 1400, false)`, [accountId, fixture.householdId]);
    for (const [id, name, type, amount, delta, date, categoryId] of [
      [ids.shoes, SHOES, "expense", "300", "-300", start, fixture.expenseCategoryId],
      [ids.boots, BOOTS, "expense", "400", "-400", start, fixture.expenseCategoryId],
      [ids.socks, SOCKS, "expense", "20", "-20", start, fixture.expenseCategoryId],
      [ids.refund, MONEY_BACK, "income", "120", "120", today, fixture.incomeCategoryId],
    ]) {
      await client.query(`INSERT INTO transactions
        (id, household_id, account_id, owner_user_id, category_id, date, currency, type, status, is_pending, is_private, name, amount,
         posted_balance_delta, posted_account_is_asset, posting_mode)
        VALUES ($1, $2, $3, NULL, $4, $5, 'ZMW', $6, 'cleared', false, false, $7, $8, $9, true, 'posted')`,
      [id, fixture.householdId, accountId, categoryId, date, type, name, amount, delta]);
    }
  });
  return { accountId, ids };
}

/** The expense the refund pays back, as the refund's own panel reads it. */
async function servedOriginal(page: Page, fixture: CompletionFixture, refundId: string) {
  const response = await page.request.get(`/api/transactions/${refundId}/refunds`, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(response.status()).toBe(200);
  return (await response.json() as { data: { original: { id: string } | null } }).data.original?.id ?? "none";
}

async function expectTouchable(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const area = await control.boundingBox();
  if (!area) throw new Error("a refund control is not on the screen");
  expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(TOUCH_PX);
  expect(area.x).toBeGreaterThanOrEqual(0);
  expect(area.x + area.width).toBeLessThanOrEqual(PHONE_WIDTH);
}

testWithMutants("a refund is linked to the expense it pays back, which lowers that month's budget spend, then unlinked", {
  corrupt: [LINK],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const { accountId, ids } = await seed(fixture);
  const observers = {
    api: () => servedOriginal(page, fixture, ids.refund),
    database: () => storedValue(`SELECT coalesce((SELECT original_transaction_id::text FROM transaction_refund_links
      WHERE refund_transaction_id = $1), 'none') AS value`, [ids.refund]),
  };
  const details = page.getByRole("dialog", { name: "Transaction details", exact: true });
  /** Moves inside the app, never reloads: figures read before a change must not be kept. */
  const openPage = (name: string) => page.getByRole("navigation", { name: "Application navigation", exact: true })
    .getByRole("link", { name, exact: true }).click();
  const openDetails = async (name: string) => {
    await openPage("Transactions");
    await page.getByRole("button", { name: new RegExp(`^View ${name}`) }).click();
    await expect(details).toBeVisible();
  };
  const closeDetails = async () => {
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
  };
  const expectLastMonth = async (spent: string, remaining: string) => {
    await openPage("Budget");
    await page.getByRole("button", { name: "Previous month" }).click();
    await expect(page.getByRole("button", { name: new RegExp(
      `^${CATEGORY} budget category, ${kwacha("1,000.00")} budgeted, ${kwacha(spent)} spent, ${kwacha(remaining)} remaining$`) })).toBeVisible();
  };

  await signInAs(page, fixture);
  await page.goto("/budget");
  await expectLastMonth("720.00", "280.00");

  await openDetails(MONEY_BACK);
  await details.getByRole("button", { name: "Link to an expense", exact: true }).click();
  await details.getByRole("searchbox", { name: "Find the original expense", exact: true }).fill("Refund");
  const offered = details.getByRole("list", { name: "Matching expenses", exact: true }).getByRole("button");
  // An expense smaller than the refund cannot be what it pays back.
  await expect(offered).toHaveCount(2);
  await expect(offered.filter({ hasText: SOCKS })).toHaveCount(0);
  const linked = await submitStep(page, { ...LINK, corruptWith: (id) => (id === ids.shoes ? ids.boots : undefined) },
    () => offered.filter({ hasText: SHOES }).click());
  expect(linked.status()).toBe(200);
  await readBack(LINK, ids.shoes, observers);
  const unlinkOriginal = details.getByRole("button", { name: `Unlink refund from ${SHOES}`, exact: true });
  await expect(unlinkOriginal).toBeVisible();
  await closeDetails();

  // The money came back this month, but it lowers what was spent in the month of the expense.
  await expectLastMonth("600.00", "400.00");

  // The expense lists the refund, and can let it go.
  await openDetails(SHOES);
  const unlinkRefund = details.getByRole("button", { name: `Unlink refund ${MONEY_BACK}`, exact: true });
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: PHONE_WIDTH, height: 812 });
  await expectTouchable(unlinkRefund);
  if (desktop) await page.setViewportSize(desktop);
  expect((await submitStep(page, UNLINK, () => unlinkRefund.click())).status()).toBe(200);
  await readBack(UNLINK, "none", observers);
  await expect(details.getByText("No refunds are linked.", { exact: true })).toBeVisible();
  await closeDetails();
  await expectLastMonth("720.00", "280.00");

  // A link moves no money, and both changes are on record.
  expect(await storedValue("SELECT balance::text AS value FROM accounts WHERE id = $1", [accountId])).toBe("1400.00");
  expect(await storedValue(`SELECT coalesce(string_agg(action, ',' ORDER BY created_at, id), 'none') AS value
    FROM audit_logs WHERE entity_type = 'transaction' AND entity_id = $1`, [ids.refund])).toBe("LINK,UNLINK");

  // The refund shows it is free again, and the picker works by touch on the narrowest screen.
  await openDetails(MONEY_BACK);
  await expect(unlinkOriginal).toHaveCount(0);
  await page.setViewportSize({ width: PHONE_WIDTH, height: 812 });
  const start = details.getByRole("button", { name: "Link to an expense", exact: true });
  await expectTouchable(start);
  await start.click();
  await expectTouchable(offered.filter({ hasText: SHOES }));
  await expectTouchable(details.getByRole("searchbox", { name: "Find the original expense", exact: true }));
  await expectTouchable(details.getByRole("button", { name: "Cancel", exact: true }));
});
