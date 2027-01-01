import { randomUUID } from "node:crypto";
import { expect, test } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";

test("the recurring list skips, pauses and resumes a saved rule through the signed routes", async ({ page }) => {
  const owner = await createCompletionFixture();
  const accountId = randomUUID();
  const ruleId = randomUUID();
  // Keep both occurrences ahead of the test run so Resume never needs to roll them forward.
  const fixtureYear = new Date().getUTCFullYear() + 1;
  const firstDueDate = `${fixtureYear}-01-15`;
  const nextDueDate = `${fixtureYear}-02-15`;
  const row = page.getByTestId("recurring-rule-row").filter({ hasText: "Monthly fare" });
  const listView = page.getByRole("button", { name: "List view" });

  const submitAction = async (menuItem: string, action: "skip" | "pause" | "resume") => {
    await row.getByRole("button", { name: "Actions", exact: true }).click();
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === `/api/recurring/${ruleId}/${action}` && res.request().method() === "POST"),
      page.getByRole("menuitem", { name: menuItem, exact: true }).click(),
    ]);
    expect(response.status()).toBe(200);
    const request = response.request();
    expect(request.headers()["x-capital-subject"]).toBe(owner.userId);
    expect(request.headers()["x-capital-household"]).toBe(owner.householdId);
    if (action !== "skip") expect(request.postData()).toBeNull();
    const { data } = await response.json();
    expect(data).toMatchObject({ id: ruleId, nextDueDate, isPaused: action === "pause" });
  };

  const expectStoredLifecycle = async (isPaused: boolean, actions: string[]) => {
    await withFixtureClient(async client => {
      const { rows } = await client.query(`SELECT r.is_paused, r.next_due_date::text, a.balance::text,
          (SELECT count(*)::int FROM transactions WHERE household_id=r.household_id) AS transaction_count
        FROM recurring_transactions r JOIN accounts a ON a.id=r.account_id WHERE r.id=$1 AND r.household_id=$2`, [ruleId, owner.householdId]);
      expect(rows).toEqual([{ is_paused: isPaused, next_due_date: nextDueDate, balance: "100.00", transaction_count: 0 }]);
      const history = await client.query("SELECT action, performed_by FROM recurring_transaction_history WHERE recurring_transaction_id=$1 ORDER BY action", [ruleId]);
      expect(history.rows).toEqual(actions.map(action => ({ action, performed_by: owner.userId })));
    });
  };

  try {
    await withFixtureClient(async client => {
      await client.query("INSERT INTO accounts (id, household_id, name, type, balance) VALUES ($1,$2,'Lifecycle cash','checking',100)",
        [accountId, owner.householdId]);
      await client.query(`INSERT INTO recurring_transactions
        (id,household_id,account_id,name,amount,type,frequency,start_date,next_due_date)
        VALUES ($1,$2,$3,'Monthly fare',11.11,'expense','monthly',$4,$4)`,
        [ruleId, owner.householdId, accountId, firstDueDate]);
    });
    await page.goto("/login");
    await page.getByLabel(/email/i).fill(owner.email, { timeout: 30_000 });
    await page.getByPlaceholder(/enter your password/i).fill(owner.password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL("/");
    await page.goto("/recurring");
    await listView.click();
    await expect(row).toBeVisible();
    await submitAction("Skip next", "skip");
    await submitAction("Pause", "pause");
    await expect(page.getByText("Rule paused", { exact: true }).first()).toBeVisible();
    await expectStoredLifecycle(true, ["paused", "skipped"]);

    await page.goto("/recurring");
    await listView.click();
    await expect(row.getByText("Paused", { exact: true })).toBeVisible();
    await submitAction("Resume", "resume");
    await expect(page.getByText("Rule resumed", { exact: true }).first()).toBeVisible();
    await expectStoredLifecycle(false, ["paused", "resumed", "skipped"]);

    await page.reload();
    await listView.click();
    await expect(row).toBeVisible();
    await expect(row.getByText("Paused", { exact: true })).toHaveCount(0);
    await row.getByRole("button", { name: "Actions", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Pause", exact: true })).toBeVisible();
  } finally {
    await withFixtureClient(async client => {
      await client.query("DELETE FROM outbox_events WHERE aggregate_id=$1 AND household_id=$2", [ruleId, owner.householdId]);
      await client.query("DELETE FROM audit_logs WHERE user_id=$1", [owner.userId]);
      await client.query("DELETE FROM recurring_transactions WHERE id=$1 AND household_id=$2", [ruleId, owner.householdId]);
      await client.query("DELETE FROM accounts WHERE id=$1 AND household_id=$2", [accountId, owner.householdId]);
      await client.query('DELETE FROM "session" WHERE sess->>\'userId\'=$1', [owner.userId]);
      await client.query("DELETE FROM households WHERE id=$1", [owner.householdId]);
      await client.query("DELETE FROM users WHERE id=$1", [owner.userId]);
    });
  }
});
