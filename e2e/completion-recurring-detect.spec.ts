import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue, storedValue } from "./utils/observe";
import { readBack, submitForData, type SubmitStep } from "./utils/submit";

/** Its corrupt mutant puts the rule on the account the payments came from, not the one chosen. */
const CONFIRM: SubmitStep = { name: "recurring-confirm", method: "POST", path: "/api/recurring/confirm", corruptField: "accountId" };

const GYM = "Gym pass", CHOIR = "Choir fees for the community hall and its garden", CINEMA = "Cinema night";
const SPENDING = "Detect spending", BILLS = "Detect bills", DOLLARS = "Detect dollars";
/** Days before today, a week apart: the next one falls in three days. */
const WEEKLY = [25, 18, 11, 4];
const TOUCH_PX = 44, PHONE_WIDTH = 320;

/** Two weekly payments and one single purchase, all from the same kwacha account. */
async function seed(fixture: CompletionFixture) {
  const accounts = { spending: randomUUID(), bills: randomUUID(), dollars: randomUUID() };
  await withFixtureClient(async (client) => {
    await client.query("UPDATE households SET time_zone='Africa/Lusaka' WHERE id=$1", [fixture.householdId]);
    for (const [id, name, currency] of [
      [accounts.spending, SPENDING, "ZMW"], [accounts.bills, BILLS, "ZMW"], [accounts.dollars, DOLLARS, "USD"],
    ]) {
      await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
        VALUES ($1, $2, NULL, $3, 'checking', $4, 5000, 5000, false)`, [id, fixture.householdId, name, currency]);
    }
    const payments = [...WEEKLY.map((days) => [GYM, "150", days]), ...WEEKLY.map((days) => [CHOIR, "80", days]), [CINEMA, "95", 9]];
    for (const [name, amount, days] of payments) {
      await client.query(`INSERT INTO transactions
        (household_id, account_id, owner_user_id, category_id, date, currency, type, status, is_pending, is_private, name, amount,
         posted_balance_delta, posted_account_is_asset, posting_mode)
        VALUES ($1, $2, NULL, $3, (now() AT TIME ZONE 'Africa/Lusaka')::date - $4::int, 'ZMW', 'expense', 'cleared', false, false, $5,
          $6::numeric, -($6::numeric), true, 'posted')`,
      [fixture.householdId, accounts.spending, fixture.expenseCategoryId, days, name, amount]);
    }
  });
  return accounts;
}

async function expectTouchable(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const area = await control.boundingBox();
  if (!area) throw new Error("a control of the scan is not on the screen");
  expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(TOUCH_PX);
  expect(area.x).toBeGreaterThanOrEqual(0);
  expect(area.x + area.width).toBeLessThanOrEqual(PHONE_WIDTH);
}

testWithMutants("a payment found in the history becomes one rule on the chosen account, and is not offered again", {
  corrupt: [CONFIRM],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accounts = await seed(fixture);
  /** Moves inside the app, never reloads: rows read before the rule was added must not be kept. */
  const openPage = (name: string) => page.getByRole("navigation", { name: "Application navigation", exact: true })
    .getByRole("link", { name, exact: true }).click();
  const transactions = (name: string) => page.getByRole("button", { name: new RegExp(`^View ${name}`) });

  await signInAs(page, fixture);
  await page.goto("/transactions");
  await expect(transactions(GYM)).toHaveCount(WEEKLY.length);
  await expect(transactions(GYM).filter({ hasText: "Recurring" })).toHaveCount(0);

  await openPage("Recurring");
  const scan = page.getByRole("dialog", { name: "Recurring Patterns", exact: true });
  const openScan = async () => {
    await page.getByRole("button", { name: "Scan", exact: true }).click();
    await expect(scan.getByRole("combobox", { name: `Destination account for ${CHOIR}`, exact: true })).toBeVisible();
  };
  await openScan();
  // A single purchase is not a pattern.
  await expect(scan.getByRole("heading", { level: 4 })).toHaveCount(2);
  await expect(scan.getByRole("heading", { name: CINEMA })).toHaveCount(0);

  const destination = scan.getByRole("combobox", { name: `Destination account for ${GYM}`, exact: true });
  // Only accounts in the payment's own currency are offered.
  await expect.poll(async () => (await destination.getByRole("option").allTextContents()).sort())
    .toEqual(["Choose an account", `${BILLS} (ZMW)`, `${SPENDING} (ZMW)`]);
  const gym = scan.locator("div.border").filter({ has: page.getByRole("heading", { name: GYM, exact: true }) });
  await expect(gym.getByText(new RegExp(`^${kwacha("150.00")}$`))).toBeVisible();
  const add = gym.getByRole("button", { name: "Add Rule", exact: true });
  await expect(add).toBeDisabled();
  await destination.selectOption(accounts.bills);

  const rule = await submitForData<{ id: string }>(page,
    { ...CONFIRM, corruptWith: (id) => (id === accounts.bills ? accounts.spending : undefined) }, () => add.click());
  const servedRule = async () => {
    const response = await page.request.get(`/api/recurring/${rule.id}`, {
      headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
    });
    expect(response.status()).toBe(200);
    return (await response.json() as { data: Record<string, unknown> }).data;
  };
  await readBack(CONFIRM, accounts.bills, {
    api: async () => responseValue((await servedRule()).accountId, "accountId"),
    database: () => storedValue("SELECT account_id::text AS value FROM recurring_transactions WHERE id = $1", [rule.id]),
  });
  expect(await servedRule()).toMatchObject({ name: GYM, type: "expense", frequency: "weekly", amount: { amount: "150.00", currency: "ZMW" },
    nextDueDate: await storedValue("SELECT ((now() AT TIME ZONE 'Africa/Lusaka')::date + 3)::text AS value", []) });

  // Only the confirmed payment leaves the list, and a new scan does not bring it back.
  await expect(destination).toHaveCount(0);
  await expect(scan.getByRole("heading", { name: CHOIR, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(scan).toBeHidden();
  await openScan();
  await expect(scan.getByRole("heading", { level: 4 })).toHaveText([CHOIR]);

  await page.setViewportSize({ width: PHONE_WIDTH, height: 812 });
  // Nothing in the window is cut off at its right edge, even with a long name.
  await expect.poll(() => scan.locator("[data-radix-scroll-area-viewport]").evaluate((area) => area.scrollWidth - area.clientWidth)).toBe(0);
  await expectTouchable(scan.getByRole("combobox", { name: `Destination account for ${CHOIR}`, exact: true }));
  await expectTouchable(scan.getByRole("button", { name: "Add Rule", exact: true }));
  await expectTouchable(scan.getByRole("button", { name: "Scan Again", exact: true }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.keyboard.press("Escape");
  await expect(scan).toBeHidden();

  await page.getByLabel("List view").click();
  const row = page.getByTestId("recurring-rule-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(GYM);
  await expect(row.getByText("Weekly", { exact: true })).toBeVisible();
  await expect(row.getByTestId("recurring-rule-amount")).toHaveText(new RegExp(`^-${kwacha("150.00")}$`));

  // The four payments belong to the rule now, and the page that listed them says so.
  await openPage("Transactions");
  await expect(transactions(GYM).filter({ hasText: "Recurring" })).toHaveCount(WEEKLY.length);
  await expect(transactions(CHOIR).filter({ hasText: "Recurring" })).toHaveCount(0);
  expect(await storedValue(`SELECT string_agg(DISTINCT name, ',') || ':' || count(*) AS value
    FROM transactions WHERE recurring_transaction_id = $1 AND is_recurring`, [rule.id])).toBe(`${GYM}:${WEEKLY.length}`);
  expect(await storedValue(`SELECT coalesce(string_agg(action, ',' ORDER BY created_at, id), 'none') AS value
    FROM audit_logs WHERE entity_type = 'recurring_rule' AND entity_id = $1`, [rule.id])).toBe("CREATE");
});
