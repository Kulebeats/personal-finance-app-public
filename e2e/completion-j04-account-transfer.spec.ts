import { randomUUID } from "node:crypto";
import type { Page, Response } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { moneyValue } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { apiAccountBalance, kwacha, responseValue, storedMoney, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const TRANSFER_PATH = "/api/transactions/transfer";
const TRANSFER: SubmitStep = { name: "account-transfer", method: "POST", path: TRANSFER_PATH, corruptField: "amount" };
const TRANSFER_EDIT: SubmitStep = {
  name: "account-transfer-edit", method: "PUT", path: /^\/api\/transactions\/transfer\/[0-9a-f-]+$/, corruptField: "amount",
};
const TRANSFER_RATE: SubmitStep = { name: "account-transfer-rate", method: "POST", path: TRANSFER_PATH, corruptField: "fxRate" };
const TRANSFER_DELETE: SubmitStep = { name: "account-transfer-delete", method: "DELETE", path: /^\/api\/transactions\/[0-9a-f-]+$/ };

interface SeedAccount { id: string; name: string; balance: string; currency: string }

async function seedAccounts(fixture: CompletionFixture, ...rows: Omit<SeedAccount, "id">[]): Promise<SeedAccount[]> {
  const accounts = rows.map((row) => ({ ...row, id: randomUUID() }));
  await withFixtureClient(async (client) => {
    for (const { id, name, balance, currency } of accounts) {
      await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, initial_balance, currency, is_private)
        VALUES ($1, $2, $3, 'checking', $4, $4, $5, false)`, [id, fixture.householdId, name, balance, currency]);
    }
  });
  return accounts;
}

const storedBalance = ({ id }: SeedAccount) =>
  storedMoney("SELECT balance::text AS amount, currency FROM accounts WHERE id=$1", [id]);

/** Opens Add Transaction as a transfer between the two accounts, with the amount filled in. */
async function startTransfer(page: Page, from: SeedAccount, to: SeedAccount, amount: string) {
  await page.getByRole("button", { name: "Add Transaction", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add Transaction", exact: true });
  await dialog.getByRole("button", { name: "TRANSFER", exact: true }).click();
  // Only what a transfer saves is offered.
  await expect(dialog.getByRole("combobox", { name: "Owner", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Add files", exact: true })).toHaveCount(0);
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "From Account", exact: true }), from.name);
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "To Account", exact: true }), to.name);
  await dialog.getByPlaceholder("0.00", { exact: true }).fill(amount);
  return { dialog, submit: dialog.getByRole("button", { name: "Add Transaction", exact: true }) };
}

/** Money movement asks for the password first; the write goes out once that is confirmed. */
async function confirmAndSend(page: Page, fixture: CompletionFixture, step: SubmitStep): Promise<Response> {
  const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
  await stepUp.getByLabel("Password", { exact: true }).fill(fixture.password);
  const response = await submitStep(page, step, () => stepUp.getByRole("button", { name: "Confirm", exact: true }).click());
  await expect(stepUp).toBeHidden();
  return response;
}

async function openEditor(page: Page, rowName: RegExp) {
  await page.getByRole("button", { name: rowName }).click();
  await page.getByRole("button", { name: "Edit transaction", exact: true }).click();
  return page.getByRole("dialog", { name: "Edit Transaction", exact: true });
}

testWithMutants("a transfer moves money between two accounts, then is changed and deleted from its details", {
  corrupt: [TRANSFER, TRANSFER_EDIT],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const [cash, savings] = await seedAccounts(fixture,
    { name: "J04 cash", balance: "1074.50", currency: "ZMW" }, { name: "J04 savings", balance: "0.00", currency: "ZMW" });
  const liveLegs = () => storedValue(
    "SELECT count(*)::text AS value FROM transactions WHERE household_id=$1 AND deleted_at IS NULL", [fixture.householdId]);

  await signInAs(page, fixture);
  await page.goto("/transactions");
  const { dialog, submit } = await startTransfer(page, cash, savings, "100.00");
  await expect(dialog.getByLabel(/^Exchange rate/)).toHaveCount(0);
  await submit.click();
  const created = await confirmAndSend(page, fixture, TRANSFER);
  expect(created.status()).toBe(201);
  await readBack(TRANSFER, moneyValue("100.00", "ZMW"), {
    api: async () => responseValue((await created.json()).data?.outflow?.amount, "outflow amount"),
    received: () => storedBalance(savings),
    account: () => apiAccountBalance(page, savings.id),
  });
  await expect(dialog).toBeHidden();
  expect(await storedBalance(cash)).toBe(moneyValue("974.50", "ZMW"));

  // Both sides are listed, each naming the other account.
  await page.reload();
  const outgoing = new RegExp(`^View Transfer, Transfer to ${savings.name}, `);
  await expect(page.getByRole("button", { name: new RegExp(`${outgoing.source}${kwacha("100.00")}$`) })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(`^View Transfer, Transfer from ${cash.name}, ${kwacha("100.00")}$`) })).toBeVisible();

  const editor = await openEditor(page, outgoing);
  await editor.getByPlaceholder("0.00", { exact: true }).fill("60.00");
  const edited = await submitStep(page, TRANSFER_EDIT,
    () => editor.getByRole("button", { name: "Save Changes", exact: true }).click());
  expect(edited.status()).toBe(200);
  await readBack(TRANSFER_EDIT, moneyValue("60.00", "ZMW"), {
    api: async () => responseValue((await edited.json()).data?.outflow?.amount, "outflow amount"),
    received: () => storedBalance(savings),
  });
  await expect(editor).toBeHidden();
  expect(await storedBalance(cash)).toBe(moneyValue("1014.50", "ZMW"));
  expect(await liveLegs()).toBe("2");

  await page.reload();
  const toDelete = await openEditor(page, outgoing);
  await toDelete.getByRole("button", { name: "Delete", exact: true }).click();
  const question = page.getByRole("alertdialog", { name: "Delete Transaction", exact: true });
  await expect(question).toContainText("removes the transfer from both accounts");
  const deleted = await submitStep(page, TRANSFER_DELETE,
    () => question.getByRole("button", { name: "Delete", exact: true }).click());
  expect(deleted.ok()).toBe(true);
  await expect(toDelete).toBeHidden();
  expect([await storedBalance(cash), await storedBalance(savings), await liveLegs()])
    .toEqual([moneyValue("1074.50", "ZMW"), moneyValue("0.00", "ZMW"), "0"]);
});

testWithMutants("a transfer between currencies needs a rate and keeps it when the amount changes", {
  corrupt: [TRANSFER_RATE],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const [dollars, wallet] = await seedAccounts(fixture,
    { name: "J04 dollars", balance: "100.00", currency: "USD" }, { name: "J04 wallet", balance: "0.00", currency: "ZMW" });
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === TRANSFER_PATH) writes.push(request.url());
  });

  await signInAs(page, fixture);
  await page.goto("/transactions");
  const { dialog, submit } = await startTransfer(page, dollars, wallet, "10.00");
  const rate = dialog.getByLabel("Exchange rate (ZMW for 1 USD)", { exact: true });
  await submit.click();
  await expect(dialog.getByText("Enter how much 1 USD is worth in ZMW, with up to 8 decimal places.", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);

  await rate.fill("26.5");
  await expect(dialog.getByText(new RegExp(`^${wallet.name} receives ${kwacha("265.00")}\\.$`))).toBeVisible();
  await submit.click();
  const created = await confirmAndSend(page, fixture, TRANSFER_RATE);
  expect(created.status()).toBe(201);
  await readBack(TRANSFER_RATE, "26.5", {
    api: async () => responseValue((await created.json()).data?.inflow?.fxRate, "inflow rate"),
    database: () => storedValue(
      "SELECT DISTINCT fx_rate::text AS value FROM transactions WHERE household_id=$1", [fixture.householdId]),
  });
  await expect(dialog).toBeHidden();
  expect([await storedBalance(dollars), await storedBalance(wallet)])
    .toEqual([moneyValue("90.00", "USD"), moneyValue("265.00", "ZMW")]);

  await page.reload();
  const editor = await openEditor(page, new RegExp(`^View Transfer, Transfer to ${wallet.name}, `));
  await expect(editor.getByLabel("Exchange rate (ZMW for 1 USD)", { exact: true })).toHaveValue("26.5");
  await editor.getByPlaceholder("0.00", { exact: true }).fill("20.00");
  const edited = await submitStep(page, TRANSFER_EDIT,
    () => editor.getByRole("button", { name: "Save Changes", exact: true }).click());
  expect(edited.status()).toBe(200);
  await expect(editor).toBeHidden();
  expect([await storedBalance(dollars), await storedBalance(wallet)])
    .toEqual([moneyValue("80.00", "USD"), moneyValue("530.00", "ZMW")]);
});
