/**
 * Recurring E2E (QA-01 rewrite).
 *
 * The previous version branched on what it found (`if (isEmpty) ... else
 * ...`, `if (itemCount === 0) ...`), so either branch passed and a page that
 * lost its rules, or lost its empty state, stayed green. Each test now builds
 * the state it asserts: an empty synthetic household for the empty states, and
 * one with a known rule due tomorrow for the list and the Upcoming Bills card.
 */
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { confirmZmwDenomination } from "./utils/recurring-seed";
import { selectRadixOption } from "./utils/locators";
import { readBack, submitForData, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { kwacha, responseValue, shownText, storedMoney } from "./utils/observe";
import { moneyValue, renderedMoney } from "./utils/money-value";

const RULE_NAME = "Synthetic water bill";
const ACCOUNT_NAME = "Synthetic bills account";
/** The Add Recurring form's one write: the rule and its first transaction together (NEW-10). */
const CREATE_RULE: SubmitStep = { name: "recurring-create", method: "POST", path: "/api/recurring/transaction", corruptField: "amount" };
/** The same write from the monthly case (NEW-10, R14); its own name gives its mutant a title of its own. */
const CREATE_MONTHLY_RULE: SubmitStep = { ...CREATE_RULE, name: "recurring-create-monthly" };
/** Typed as a user would; no digits, since the form drops numeric tokens from merchant names. */
const TYPED_NAME = "Raven water delivery";
/** What the form's merchant cleaner saves: each word capitalised. */
const CREATED_NAME = "Raven Water Delivery";

interface CreatedRule { id: string; name: string; frequency: string; amount: unknown; nextDueDate: string }
interface StoredSchedule { start_date: string; next_due_date: string; days_to_next: number; month_after_start: string; transaction_date: string }

/**
 * NEW-10: the rule's stored schedule and the date of the transaction it was created with.
 * `month_after_start` is the same day a month after the start, clamped to that month's last day
 * (Postgres date + interval '1 month'), which is where a monthly rule's next due date falls.
 */
async function storedSchedule(ruleId: string, householdId: string): Promise<StoredSchedule[]> {
  const { rows } = await withFixtureClient((client) => client.query<StoredSchedule>(
    `SELECT r.start_date::text AS start_date, r.next_due_date::text AS next_due_date,
            (r.next_due_date - r.start_date)::int AS days_to_next,
            (r.start_date + interval '1 month')::date::text AS month_after_start, t.date::date::text AS transaction_date
       FROM recurring_transactions r JOIN transactions t ON t.recurring_transaction_id = r.id
      WHERE r.id = $1 AND r.household_id = $2`, [ruleId, householdId]));
  return rows;
}

/** Opens Add Recurring and fills an expense on the synthetic account; the frequency is left to the caller. */
async function fillRecurringExpense(page: Page, merchant: string, amount: string) {
  await page.getByRole("button", { name: /add recurring/i }).click();
  const dialog = page.getByRole("dialog", { name: "Add Transaction", exact: true });
  await expect(dialog.getByRole("checkbox", { name: "Recurring Transaction" })).toBeChecked();
  await dialog.getByRole("button", { name: "DEBIT (Expense)", exact: true }).click();
  await dialog.getByPlaceholder("0.00", { exact: true }).fill(amount);
  await dialog.getByRole("combobox").filter({ hasText: "Select merchant" }).click();
  await page.getByPlaceholder("Search merchants...", { exact: true }).fill(merchant);
  await page.getByPlaceholder("Search merchants...", { exact: true }).press("Escape");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Account", exact: true }), new RegExp(`^${ACCOUNT_NAME}$`));
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Category", exact: true }), /^Golden Expense$/);
  return dialog;
}

async function householdWithAccount(): Promise<{ fixture: CompletionFixture; accountId: string }> {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await withFixtureClient((client) => client.query(
    "INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private) VALUES ($1, $2, $3, 'checking', 500, 'ZMW', false)",
    [accountId, fixture.householdId, ACCOUNT_NAME]));
  return { fixture, accountId };
}

async function householdWithRule(): Promise<CompletionFixture> {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private) VALUES ($1, $2, 'Synthetic bills account', 'checking', 500, 'ZMW', false)",
        [accountId, fixture.householdId]);
      const ruleId = randomUUID();
      await client.query(`INSERT INTO recurring_transactions
          (id, household_id, account_id, name, amount, type, frequency, start_date, next_due_date)
        VALUES ($1, $2, $3, $4, 45.50, 'expense', 'monthly', CURRENT_DATE, CURRENT_DATE + 1)`,
      [ruleId, fixture.householdId, accountId, RULE_NAME]);
      await confirmZmwDenomination(client, [ruleId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return fixture;
}

async function openRecurring(page: Page, fixture: CompletionFixture) {
  await signInAs(page, fixture);
  await page.goto("/recurring");
  await expect(page.getByRole("heading", { name: "Recurring", level: 1 })).toBeVisible({ timeout: 30_000 });
}

test.describe("Recurring create form", () => {
  // QA-01: mutation-checked by scripts/e2e-mutation-check.mjs (a corrupt amount must turn the read-back red).
  testWithMutants("Add Recurring submits a weekly rule that the list, the API and the database read back", { corrupt: [CREATE_RULE] }, async (page) => {
    const { fixture, accountId } = await householdWithAccount();
    await openRecurring(page, fixture);
    const dialog = await fillRecurringExpense(page, TYPED_NAME, "37.25");
    // Not the monthly default, so a dropped choice shows.
    await selectRadixOption(page, dialog.getByRole("combobox", { name: "Frequency", exact: true }), /^Weekly$/);
    const created = await submitForData<{ recurringRule: CreatedRule }>(page, CREATE_RULE,
      () => dialog.getByRole("button", { name: "Add Transaction", exact: true }).click());
    await expect(dialog).toBeHidden();
    const rule = created.recurringRule;
    expect(rule).toMatchObject({ name: CREATED_NAME, frequency: "weekly" });

    await page.reload();
    await page.getByLabel("List view").click();
    const row = page.getByTestId("recurring-rule-row").filter({ hasText: CREATED_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.getByText("Weekly", { exact: true })).toBeVisible();
    const cell = row.getByTestId("recurring-rule-amount");
    const readRule = await page.request.get(`/api/recurring/${rule.id}`);
    expect(readRule.status()).toBe(200);
    const readBody = (await readRule.json()) as { data: CreatedRule };
    expect(readBody.data).toMatchObject({ id: rule.id, name: CREATED_NAME, frequency: "weekly" });
    await readBack(CREATE_RULE, moneyValue("37.25", "ZMW"), {
      created: async () => responseValue(rule.amount, "amount"),
      api: async () => responseValue(readBody.data.amount, "amount"),
      db: () => storedMoney(`SELECT r.amount::text AS amount, h.new_state->>'currency' AS currency
          FROM recurring_transactions r JOIN recurring_transaction_history h
            ON h.recurring_transaction_id = r.id AND h.action = 'denomination_confirmed_v1'
         WHERE r.id = $1 AND r.household_id = $2`, [rule.id, fixture.householdId]),
      // The painted amount without its expense sign; the full cell, sign included, is checked below.
      cell: async () => renderedMoney((await shownText(cell)).replace(/^-/, "")),
    });
    // The painted cell in full, after the read-back so a corrupt amount fails there first:
    // an expense sign, then exactly K37.25.
    await expect(cell).toHaveText(new RegExp(`^-${kwacha("37.25")}$`));
    const { rows } = await withFixtureClient((client) => client.query(
      `SELECT name, account_id, category_id, frequency::text AS frequency, type FROM recurring_transactions
        WHERE id = $1 AND household_id = $2`, [rule.id, fixture.householdId]));
    expect(rows).toEqual([{ name: CREATED_NAME, account_id: accountId, category_id: fixture.expenseCategoryId, frequency: "weekly", type: "expense" }]);
    // NEW-10: the schedule starts on the transaction's date and the next one is due a week later, as the API says.
    const [schedule] = await storedSchedule(rule.id, fixture.householdId);
    expect(schedule).toMatchObject({ days_to_next: 7, start_date: schedule.transaction_date });
    expect(readBody.data.nextDueDate.slice(0, 10)).toBe(schedule.next_due_date);
  });

  // Not mutation-checked itself: a corrupt mutant rewrites the first create, which here is the refused one.
  // The create write is mutation-checked by the test above.
  test("a server field error shows on the amount field, saves nothing, and the corrected submit stores the schedule", async ({ page }) => {
    const { fixture, accountId } = await householdWithAccount();
    await openRecurring(page, fixture);
    // Three decimals: the form accepts it, the server's money schema does not.
    const dialog = await fillRecurringExpense(page, "Cedar garden delivery", "41.255");
    await selectRadixOption(page, dialog.getByRole("combobox", { name: "Frequency", exact: true }), /^Every 2 weeks$/);
    const add = () => dialog.getByRole("button", { name: "Add Transaction", exact: true }).click();
    const accountRows = async () => (await withFixtureClient((client) => client.query(
      `SELECT (SELECT count(*)::int FROM transactions WHERE account_id = $1) AS transactions,
              (SELECT count(*)::int FROM recurring_transactions WHERE account_id = $1) AS rules,
              balance::text AS balance FROM accounts WHERE id = $1`, [accountId]))).rows;
    expect(await accountRows()).toEqual([{ transactions: 0, rules: 0, balance: "500.00" }]);

    const refused = await submitStep(page, CREATE_RULE, add);
    expect(refused.status()).toBe(400);
    const { error } = await refused.json() as { error: { fields: Array<{ field: string; message: string; code?: string }> } };
    expect(error.fields).toContainEqual(expect.objectContaining({ field: "amount.amount", message: "Invalid amount format" }));
    // On the amount field itself: its control is invalid and describedby the message that shows the server's text.
    const amountControl = dialog.getByPlaceholder("0.00", { exact: true }).locator("xpath=..");
    await expect(amountControl).toHaveAttribute("aria-invalid", "true");
    const messageId = (await amountControl.getAttribute("aria-describedby"))?.split(/\s+/).find((id) => id.endsWith("-form-item-message"));
    expect(messageId, "the amount control references no form message").toBeDefined();
    await expect(dialog.locator(`[id="${messageId}"]`)).toHaveText("Invalid amount format");
    await expect(dialog.getByText("Check the highlighted fields.")).toBeVisible();
    expect(await accountRows()).toEqual([{ transactions: 0, rules: 0, balance: "500.00" }]);

    await dialog.getByPlaceholder("0.00", { exact: true }).fill("41.25");
    const created = await submitForData<{ recurringRule: CreatedRule }>(page, CREATE_RULE, add);
    await expect(dialog).toBeHidden();
    const readRule = await page.request.get(`/api/recurring/${created.recurringRule.id}`);
    expect(readRule.status()).toBe(200);
    const readBody = (await readRule.json()) as { data: CreatedRule };
    expect(readBody.data).toMatchObject({ id: created.recurringRule.id, frequency: "biweekly" });
    const [schedule] = await storedSchedule(created.recurringRule.id, fixture.householdId);
    expect(schedule).toMatchObject({ days_to_next: 14, start_date: schedule.transaction_date });
    expect(readBody.data.nextDueDate.slice(0, 10)).toBe(schedule.next_due_date);
    expect(await accountRows()).toEqual([{ transactions: 1, rules: 1, balance: "458.75" }]);
  });

  // NEW-10 / R14: the monthly case through the form. Mutation-checked by scripts/e2e-mutation-check.mjs
  // under its own step name (a corrupt amount must turn the read-back red).
  testWithMutants("Add Recurring submits a monthly rule whose next due date the API and the database read back", { corrupt: [CREATE_MONTHLY_RULE] }, async (page) => {
    const { fixture, accountId } = await householdWithAccount();
    await openRecurring(page, fixture);
    const dialog = await fillRecurringExpense(page, TYPED_NAME, "52.75");
    // Monthly is the form's default; choose it explicitly, as the case under test.
    await selectRadixOption(page, dialog.getByRole("combobox", { name: "Frequency", exact: true }), /^Monthly$/);
    const created = await submitForData<{ recurringRule: CreatedRule }>(page, CREATE_MONTHLY_RULE,
      () => dialog.getByRole("button", { name: "Add Transaction", exact: true }).click());
    await expect(dialog).toBeHidden();
    const rule = created.recurringRule;
    expect(rule).toMatchObject({ name: CREATED_NAME, frequency: "monthly" });
    expect(rule.nextDueDate, "the 201 carries no next due date").toMatch(/^\d{4}-\d{2}-\d{2}/);

    await page.reload();
    await page.getByLabel("List view").click();
    const row = page.getByTestId("recurring-rule-row").filter({ hasText: CREATED_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.getByText("Monthly", { exact: true })).toBeVisible();
    const readRule = await page.request.get(`/api/recurring/${rule.id}`);
    expect(readRule.status()).toBe(200);
    const readBody = (await readRule.json()) as { data: CreatedRule };
    expect(readBody.data).toMatchObject({ id: rule.id, name: CREATED_NAME, frequency: "monthly" });
    await readBack(CREATE_MONTHLY_RULE, moneyValue("52.75", "ZMW"), {
      created: async () => responseValue(rule.amount, "amount"),
      api: async () => responseValue(readBody.data.amount, "amount"),
      db: () => storedMoney(`SELECT r.amount::text AS amount, h.new_state->>'currency' AS currency
          FROM recurring_transactions r JOIN recurring_transaction_history h
            ON h.recurring_transaction_id = r.id AND h.action = 'denomination_confirmed_v1'
         WHERE r.id = $1 AND r.household_id = $2`, [rule.id, fixture.householdId]),
    });
    const { rows } = await withFixtureClient((client) => client.query(
      `SELECT account_id, frequency::text AS frequency FROM recurring_transactions
        WHERE id = $1 AND household_id = $2`, [rule.id, fixture.householdId]));
    expect(rows).toEqual([{ account_id: accountId, frequency: "monthly" }]);
    // NEW-10: the schedule starts on the transaction's date and the next one is due a month later
    // (same day, clamped to the month's end), as the create response and the API both say.
    const [schedule] = await storedSchedule(rule.id, fixture.householdId);
    expect(schedule).toMatchObject({ start_date: schedule.transaction_date, next_due_date: schedule.month_after_start });
    expect(rule.nextDueDate.slice(0, 10)).toBe(schedule.next_due_date);
    expect(readBody.data.nextDueDate.slice(0, 10)).toBe(schedule.next_due_date);
  });
});

const upcomingCard = (page: Page) => page.getByTestId("upcoming-bills-list");

test.describe("Recurring with no rules", () => {
  test("the list view shows the empty state and its call to action", async ({ page }) => {
    await openRecurring(page, await createCompletionFixture());
    await page.getByLabel("List view").click();
    await expect(page.getByRole("heading", { name: "No recurring rules" })).toBeVisible();
    await expect(page.getByRole("button", { name: /add your first rule/i })).toBeVisible();
  });

  test("the Upcoming Bills card says there are none", async ({ page }) => {
    await openRecurring(page, await createCompletionFixture());
    await expect(page.getByRole("heading", { name: "Upcoming Bills" })).toBeVisible();
    await expect(upcomingCard(page).getByText("No upcoming bills")).toBeVisible();
    await expect(page.getByTestId("upcoming-bill-item")).toHaveCount(0);
  });
});

test.describe("Recurring with a rule due tomorrow", () => {
  test("shows the header, total and view toggle", async ({ page }) => {
    await openRecurring(page, await householdWithRule());
    // The total sums every rule proven in the household currency (FIN-05):
    // the seeded bill is counted, and none is left out.
    const heading = page.getByRole("heading", { name: "Total Recurring" });
    const totalCard = heading.locator("..");
    // Exactly K45.50 as the card's headline amount, the line under its heading
    // (not 145.50, not another currency; the Bills line below repeats it).
    await expect(heading.locator("xpath=following-sibling::div[1]")).toHaveText(/^K\s?45\.50$/);
    await expect(totalCard).not.toContainText(/not included/);
    await expect(page.getByLabel("Calendar view")).toBeVisible();
    await expect(page.getByLabel("List view")).toBeVisible();
  });

  test("the list view shows the rule under its column headers", async ({ page }) => {
    await openRecurring(page, await householdWithRule());
    await page.getByLabel("List view").click();
    await expect(page.getByText("Merchant", { exact: true })).toBeVisible();
    await expect(page.getByText("Frequency", { exact: true })).toBeVisible();
    // Scoped to the list's own rows: the sidebar and Upcoming Bills also show the name.
    const row = page.getByTestId("recurring-rule-row");
    await expect(row).toHaveCount(1);
    await expect(row.getByText(RULE_NAME, { exact: true })).toBeVisible();
    await expect(row.getByText(/monthly/i)).toBeVisible();
    // The amount cell in full (lib/format: sign, then K, no space): not
    // 145.50, not another currency.
    await expect(row.getByText(/^-K\s?45\.50$/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "No recurring rules" })).toHaveCount(0);
  });

  test("the Upcoming Bills card lists the rule", async ({ page }) => {
    await openRecurring(page, await householdWithRule());
    const item = page.getByTestId("upcoming-bill-item");
    await expect(item).toHaveCount(1);
    await expect(item.getByText(RULE_NAME, { exact: true })).toBeVisible();
    await expect(item.getByText(/^K\s?45\.50$/)).toBeVisible();
    await expect(upcomingCard(page).getByText("No upcoming bills")).toHaveCount(0);
  });

  test("navigates to the next and previous month", async ({ page }) => {
    await openRecurring(page, await householdWithRule());
    const monthHeading = page.getByRole("heading", { level: 2 });
    const initialMonth = (await monthHeading.textContent()) ?? "";
    expect(initialMonth.trim()).not.toBe("");
    await page.getByLabel("Next month").click();
    await expect(monthHeading).not.toHaveText(initialMonth);
    await page.getByLabel("Previous month").click();
    await expect(monthHeading).toHaveText(initialMonth);
  });

  test("opens the Add Recurring transaction dialog", async ({ page }) => {
    await openRecurring(page, await householdWithRule());
    await page.getByRole("button", { name: /add recurring/i }).click();
    await expect(page.getByRole("dialog", { name: /add transaction/i })).toBeVisible();
  });

  test("opens the recurring pattern scan dialog", async ({ page }) => {
    await openRecurring(page, await householdWithRule());
    await page.getByRole("button", { name: /^scan$/i }).click();
    const dialog = page.getByRole("dialog", { name: /recurring patterns/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/scan your history to find potential recurring/i)).toBeVisible();
  });
});
