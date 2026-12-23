import { randomUUID } from "node:crypto";
import type { Request, Response } from "@playwright/test";
import { expect } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { readBack, submitForData, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedMoney } from "./utils/observe";
import { moneyValue } from "./utils/money-value";

/** The dialog's create write; its corrupt mutant saves a different amount (QA-01, scripts/e2e-mutation-check.mjs). */
const CREATE_TRANSACTION = { name: "transaction", method: "POST", path: "/api/transactions", corruptField: "amount" } satisfies SubmitStep;

/**
 * FIN-17: the Transactions summary is never stale after a write. A transaction
 * added through the page's own dialog shows in the summary without a reload, and
 * the new totals come from a summary read made after the write committed.
 */
testWithMutants("the transaction summary refreshes after a transaction is added", { corrupt: [CREATE_TRANSACTION] }, async (page) => {
  const fixture = await createCompletionFixture();
  const accountName = `FIN17 cash ${randomUUID().slice(0, 8)}`;
  await withFixtureClient(client => client.query(
    "INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private) VALUES ($1, $2, $3, 'checking', 0, 'ZMW', false)",
    [randomUUID(), fixture.householdId, accountName]));
  await signInAs(page, fixture);

  const [initial] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "GET" &&
      new URL(response.url()).pathname === "/api/transactions/summary"),
    page.goto("/transactions"),
  ]);
  expect(initial.status()).toBe(200);
  expect(await initial.json()).toMatchObject({ success: true, data: { transactionCount: 0 } });

  // A late response to a GET sent before the POST acknowledgement cannot qualify.
  const writeUrl = new URL(CREATE_TRANSACTION.path, initial.url()).href;
  const writes: Response[] = [];
  const refreshRequests = new Set<Request>();
  const refreshes: Response[] = [];
  page.on("request", (request) => {
    if (writes.some((response) => response.status() === 201) &&
        request.method() === "GET" && request.url() === initial.url()) refreshRequests.add(request);
  });
  page.on("response", (response) => {
    if (response.request().method() === "POST" && response.url() === writeUrl) writes.push(response);
    if (refreshRequests.has(response.request())) refreshes.push(response);
  });
  const summary = page.getByRole("region", { name: "Transaction summary" });
  // The count has its own element. Matching it exactly keeps the date range out of
  // the match, and "10 transactions" does not pass for "0 transactions".
  await expect(summary.getByText("0 transactions", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Add Transaction", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add Transaction", exact: true });
  await dialog.getByRole("button", { name: "CREDIT (Income)", exact: true }).click();
  await dialog.getByPlaceholder("0.00", { exact: true }).fill("20.00");
  await dialog.getByRole("combobox", { name: "Account", exact: true }).click();
  await page.getByRole("option", { name: accountName, exact: true }).click();
  await dialog.getByRole("combobox", { name: "Category", exact: true }).click();
  await page.getByRole("option", { name: "Golden Income", exact: true }).click();
  const created = await submitForData<{ id: string; amount: unknown }>(page, CREATE_TRANSACTION,
    () => dialog.getByRole("button", { name: "Add Transaction", exact: true }).click());
  await expect(dialog).toBeHidden();
  // The saved amount, before the summary checks below, which a wrong amount would also fail.
  await readBack(CREATE_TRANSACTION, moneyValue("20.00", "ZMW"), {
    api: async () => responseValue(created.amount, "amount"),
    db: () => storedMoney("SELECT amount::text AS amount, currency FROM transactions WHERE id=$1 AND household_id=$2",
      [created.id, fixture.householdId]),
  });

  expect(writes.map((response) => response.status())).toEqual([201]);
  await expect.poll(() => refreshes.length, { message: "a summary GET must start after the create response" })
    .toBeGreaterThan(0);
  const [refresh] = refreshes;
  expect(refresh.status()).toBe(200);
  expect(await refresh.json()).toMatchObject({
    success: true,
    data: {
      transactionCount: 1, totalIncome: { amount: "20.00", currency: "ZMW" },
      totalExpenses: { amount: "0.00", currency: "ZMW" }, netFlow: { amount: "20.00", currency: "ZMW" },
    },
  });

  // The open page must paint the fresh totals without a reload.
  await expect(summary.getByText("1 transaction", { exact: true })).toBeVisible();
  await expect(summary.getByText("K20.00", { exact: true })).toBeVisible();
  await expect(summary.getByText("+K20.00", { exact: true })).toBeVisible();
});
