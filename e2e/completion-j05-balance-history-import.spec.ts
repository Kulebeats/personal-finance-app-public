import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { amountOnly, moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedMoney } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

/** Rows are sent oldest first; the corrupt mutant saves another balance for 1 March. */
const IMPORT: SubmitStep = {
  name: "balance-history-import", method: "POST",
  path: /^\/api\/accounts\/[0-9a-f-]+\/balance-history\/import$/, corruptField: "data.1.amount",
};

testWithMutants("a balance history file is imported to the cent, and its download can be imported again", {
  corrupt: [IMPORT],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, balance, initial_balance)
      VALUES ($1, $2, 'Synthetic Acacia Savings', 'savings', 'ZMW', '900.00', '900.00')`, [accountId, fixture.householdId]);
    await client.query(`INSERT INTO account_balance_snapshots (account_id, date, balance)
      VALUES ($1, '2025-01-01', '500.00'), ($1, '2025-03-01', '100.00')`, [accountId]);
  });
  const stored = async () => (await withFixtureClient((client) => client.query<{ row: string }>(
    `SELECT to_char(date, 'YYYY-MM-DD') || ' ' || balance AS row FROM account_balance_snapshots
     WHERE account_id = $1 AND date < '2025-12-31' ORDER BY date`, [accountId]))).rows.map(({ row }) => row);
  const imports = async () => (await withFixtureClient((client) => client.query(
    `SELECT household_id, user_id, details->'newValue'->>'imported' AS imported, details->'newValue'->'dateRange' AS range
     FROM audit_logs WHERE entity_type = 'balance_history_import' AND entity_id = $1 ORDER BY created_at`, [accountId]))).rows;

  await signInAs(page, fixture);
  await page.goto(`/accounts/${accountId}`);
  const edit = page.getByRole("button", { name: "Edit", exact: true });
  const dialog = page.getByRole("dialog", { name: "Import Balance History", exact: true });
  const add = dialog.getByRole("button", { name: /^Add \d+ entries$/ });
  const choose = (name: string, text: string) => dialog.locator('input[type="file"]')
    .setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
  const openImport = async () => {
    await edit.click();
    await page.getByRole("menuitem", { name: "Import balance history", exact: true }).click();
    await expect(dialog).toBeVisible();
  };
  const before = ["2025-01-01 500.00", "2025-03-01 100.00"];

  // Without quotes the comma splits the amount: nothing is sent, least of all 1.00.
  await openImport();
  await choose("split.csv", "Date,Amount\n2025-03-01,1,234.56\n");
  await expect(dialog.getByText(/Row 2: .*Put quotes around an amount that contains commas/)).toBeVisible();
  await expect(add).toBeDisabled();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();

  // The household's calendar refuses a future day for the whole file.
  await choose("future.csv", "Date,Amount\n2025-02-01,1.00\n2099-01-01,2.00\n");
  await expect(add).toHaveText("Add 2 entries");
  expect((await submitStep(page, { ...IMPORT, name: "balance-history-refused", corruptField: undefined }, () => add.click())).status()).toBe(400);
  await expect(dialog.getByText("future.csv", { exact: true })).toBeVisible();
  expect(await stored()).toEqual(before);
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();

  await choose("balances.csv", 'Date,Amount\r\n2025-03-01,"1,234.56"\r\n2025-02-01,-40.5\r\n');
  await expect(dialog.getByRole("row", { name: "2025-03-01 1,234.56", exact: true })).toBeVisible();
  const saved = await submitStep(page, IMPORT, () => add.click());
  expect(saved.status()).toBe(200);
  expect((await saved.json()).data).toEqual({ imported: 2 });
  await expect(dialog).toBeHidden();
  await readBack(IMPORT, moneyValue("1234.56", "ZMW"), {
    database: () => storedMoney(`SELECT s.balance::text AS amount, a.currency FROM account_balance_snapshots s
      JOIN accounts a ON a.id = s.account_id WHERE a.id = $1 AND a.household_id = $2 AND s.date = '2025-03-01'`, [accountId, fixture.householdId]),
    api: async () => {
      const response = await page.request.get(`/api/accounts/${accountId}/balance-history?dateRange=all`, {
        headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
      });
      expect(response.status()).toBe(200);
      const { data } = await response.json() as { data: { date: string; balance: unknown }[] };
      return amountOnly(responseValue(data.find((point) => point.date === "2025-03-01")?.balance, "balance"));
    },
  });
  const after = ["2025-01-01 500.00", "2025-02-01 -40.50", "2025-03-01 1234.56"];
  expect(await stored()).toEqual(after);
  const range = { start: "2025-02-01", end: "2025-03-01" };
  const first = { household_id: fixture.householdId, user_id: fixture.userId, imported: "2", range };
  expect(await imports()).toEqual([first]);
  // History never moves the account's own balance.
  expect(await storedMoney("SELECT balance::text AS amount, currency FROM accounts WHERE id = $1", [accountId]))
    .toBe(moneyValue("900.00", "ZMW"));

  // The file the app writes is one it can read: importing it again changes nothing.
  await edit.click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Download balance history", exact: true }).click(),
  ]);
  const exported = await readFile(await download.path(), "utf8");
  await openImport();
  await choose("again.csv", exported);
  await expect(add).toBeEnabled();
  const again = await submitStep(page, { ...IMPORT, name: "balance-history-again", corruptField: undefined }, () => add.click());
  expect(again.status()).toBe(200);
  await expect(dialog).toBeHidden();
  expect(await stored()).toEqual(after);
  expect(await imports()).toHaveLength(2);
});
