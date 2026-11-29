import { randomUUID } from "node:crypto";
import { expect, type Page } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";

/**
 * R13: fee-inclusive fractional trades booked from the holding dialog, read
 * back as FIFO lots and disposals.
 *
 * QA-01 / R20.2: the buy is mutation-checked (scripts/e2e-mutation-check.mjs).
 * Quantity, price, fee and amount must reconcile on the server, so a change to
 * any one of them is refused; the mutant moves the buy's trade date back a day
 * instead, which the server accepts and only the read-back of that date sees.
 */
const TRADES_PATH = "/api/investments/transactions";
const TRADE_DATES = { Buy: "2026-11-02", Sell: "2026-11-03" } as const;

/** One calendar day earlier, on the YYYY-MM-DD text (UTC calendar, no zone can move it). */
function dayBefore(value: unknown): unknown {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

const BUY: SubmitStep = { name: "buy", method: "POST", path: TRADES_PATH, corruptField: "transactionDate", corruptWith: dayBefore };
const SELL: SubmitStep = { name: "sell", method: "POST", path: TRADES_PATH };

async function apiTradeDate(page: Page, holdingId: string, type: "buy" | "sell"): Promise<string> {
  const response = await page.request.get(TRADES_PATH);
  expect(response.status()).toBe(200);
  const { data } = await response.json() as { data: { holdingId: string; type: string; transactionDate: unknown }[] };
  const trades = data.filter((trade) => trade.holdingId === holdingId && trade.type === type);
  if (trades.length !== 1) throw new Error(`expected one ${type} for the holding, found ${trades.length}`);
  return responseValue(trades[0].transactionDate, "transactionDate");
}

testWithMutants("books fee-inclusive fractional trades from the holding dialog and reads back the FIFO gain", { corrupt: [BUY] }, async (page) => {
  const fixture = await createCompletionFixture();
  const account = randomUUID(), security = randomUUID(), holding = randomUUID();
  await withFixtureClient(async client => {
    await client.query("insert into accounts(id,household_id,name,type,currency) values($1,$2,'Trade custody','checking','ZMW')", [account, fixture.householdId]);
    await client.query("insert into securities(id,symbol,name,type,currency,current_price) values($1,$2,'Fractional fee fixture','stock','ZMW',0.6667)", [security, "T" + security.slice(0, 8)]);
    await client.query("insert into holdings(id,household_id,security_id,account_id,quantity) values($1,$2,$3,$4,0)", [holding, fixture.householdId, security, account]);
  });
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/");
  for (const type of ["Buy", "Sell"] as const) {
    await page.goto("/investments");
    const row = page.getByRole("row").filter({ hasText: "Fractional fee fixture" });
    await row.hover();
    await row.getByRole("button", { name: "Record", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: type, exact: true }).click();
    await dialog.getByLabel("Quantity").fill("1.5");
    await dialog.getByLabel("Price per Share").fill("0.6667");
    await dialog.getByLabel("Transaction Date").fill(TRADE_DATES[type]);
    const fee = dialog.getByLabel("Trade fee"), save = dialog.getByRole("button", { name: "Record " + type });
    await fee.fill("1e");
    await expect(fee).toHaveValue("1e");
    await expect(save).toBeDisabled();
    await fee.fill("0.01");
    const posted = await submitStep(page, type === "Buy" ? BUY : SELL, () => save.click());
    expect(posted.status()).toBe(201);
    await expect(dialog).toBeHidden();
    if (type === "Buy") {
      // Before the sell: a buy stored on another day would also fail the lot checks below.
      await readBack(BUY, TRADE_DATES.Buy, {
        api: () => apiTradeDate(page, holding, "buy"),
        db: () => storedValue("select transaction_date::text as value from investment_transactions where household_id=$1 and holding_id=$2 and type='buy'",
          [fixture.householdId, holding]),
      });
    }
  }
  await page.reload();
  const rows = await withFixtureClient(async client => (await client.query(`
    select h.quantity, l.remaining_quantity, l.cost_basis as bought, b.price, b.fees as buy_fee,
      s.fees as sell_fee, d.proceeds, d.realized_gain, b.transaction_date::text as bought_on, s.transaction_date::text as sold_on from holdings h
    join tax_lots l on l.holding_id=h.id join investment_transactions b on b.id=l.transaction_id
    join tax_lot_disposals d on d.tax_lot_id=l.id join investment_transactions s on s.id=d.transaction_id
    where h.id=$1 and h.household_id=$2`, [holding, fixture.householdId])).rows);
  expect(rows).toEqual([{ quantity: "0.00000000", remaining_quantity: "0.00000000", bought: "1.01", price: "0.6667",
    buy_fee: "0.01", sell_fee: "0.01", proceeds: "0.99", realized_gain: "-0.02", bought_on: TRADE_DATES.Buy, sold_on: TRADE_DATES.Sell }]);
});
