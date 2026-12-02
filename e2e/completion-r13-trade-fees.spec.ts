import { randomUUID } from "node:crypto";
import { expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { recordAcceptedWrite, writeOwner } from "./utils/write-ledger";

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

async function manualTradeState(fixture: CompletionFixture) {
  return withFixtureClient(async client => {
    const household = [fixture.householdId];
    const accounts = (await client.query("select id, name, currency, balance::text from accounts where household_id=$1 order by id", household)).rows;
    const holdings = (await client.query("select * from holdings where household_id=$1 order by id", household)).rows;
    const trades = (await client.query<{ id: string; type: string }>(
      "select *, transaction_date::text as trade_date from investment_transactions where household_id=$1 order by id", household,
    )).rows;
    const lots = (await client.query<{ id: string }>("select * from tax_lots where household_id=$1 order by id", household)).rows;
    const disposals = (await client.query(
      "select *, disposed_date::text as sale_date from tax_lot_disposals where household_id=$1 order by id", household,
    )).rows;
    const receipts = (await client.query("select * from investment_manual_trade_receipts where household_id=$1 order by idempotency_key", household)).rows;
    const cash = (await client.query("select * from transactions where household_id=$1 order by id", household)).rows;
    const audits = (await client.query<{ entity_id: string | null }>(`select * from audit_logs where entity_type='investment_transaction'
      and (user_id=$1 or household_id=$2 or entity_id=any($3::uuid[])) order by id`,
      [fixture.userId, fixture.householdId, trades.map(row => row.id)],
    )).rows;
    return { accounts, holdings, trades, lots, disposals, receipts, cash, audits };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isTradeAcknowledgment(body: unknown): body is { success: true; data: { id: string } } {
  if (typeof body !== "object" || body === null || !("success" in body) || body.success !== true || !("data" in body)) return false;
  const { data } = body;
  return typeof data === "object" && data !== null && "id" in data && typeof data.id === "string" && UUID.test(data.id);
}

testWithMutants("retries a committed manual sale after a lost acknowledgment and holding remount", {}, async (page) => {
  const fixture = await createCompletionFixture();
  const ownedOrigin = loadTestTarget().server?.origin;
  if (!ownedOrigin) throw new Error("Manual trade recovery requires the marked owned browser origin");
  const securityId = randomUUID();
  const securityName = "Synthetic manual sale " + securityId.slice(0, 8);
  const custodyName = "Manual sale custody";
  await withFixtureClient(client => client.query(
    "insert into securities(id,symbol,name,type,currency,current_price) values($1,$2,$3,'stock','ZMW',5.25)",
    [securityId, "W" + securityId.slice(0, 8), securityName],
  ));
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/");

  await page.goto("/accounts");
  await page.getByRole("button", { name: /add account/i }).click();
  const accountDialog = page.getByRole("dialog");
  await accountDialog.getByRole("button", { name: /^Investment BOZ Bonds, Stocks$/ }).click();
  await accountDialog.getByLabel("Account Name", { exact: true }).fill(custodyName);
  await accountDialog.locator("#balance").fill("125");
  const custody = await submitStep(page, { name: "sale-retry-custody", method: "POST", path: "/api/accounts" },
    () => accountDialog.getByRole("button", { name: "Save Account", exact: true }).click());
  expect(custody.status()).toBe(201);
  const accountId: string = (await custody.json()).data.id;

  await page.goto("/investments");
  await page.getByRole("button", { name: "Add Your First Holding", exact: true }).click();
  const openingDialog = page.getByRole("dialog");
  await openingDialog.getByPlaceholder(/Search securities/).fill(securityName);
  await openingDialog.getByRole("button").filter({ hasText: securityName }).click();
  const accountPicker = openingDialog.getByRole("combobox", { name: /^Investment Account\b/ });
  await accountPicker.click();
  await page.getByRole("option", { name: custodyName, exact: true }).click();
  await expect(accountPicker).toHaveText(custodyName);
  await openingDialog.getByLabel("Quantity", { exact: false }).fill("3");
  await openingDialog.getByLabel("Purchase Price (ZMW)", { exact: false }).fill("4.25");
  await openingDialog.getByLabel("Purchase Date", { exact: true }).fill("2026-01-20");
  const opening = await submitStep(page, { name: "sale-retry-opening", method: "POST", path: "/api/investments/holdings" },
    () => openingDialog.getByRole("button", { name: "Add Holding", exact: true }).click());
  expect(opening.status()).toBe(201);
  expect(opening.request().postDataJSON()).toMatchObject({
    accountId, securityId, expectedCurrency: "ZMW", quantity: "3", costBasis: "12.75",
  });
  const holdingId: string = (await opening.json()).data.id;
  await expect(openingDialog).toBeHidden();
  const row = page.getByRole("row").filter({ hasText: securityName });
  const record = row.getByRole("button", { name: "Record", exact: true });
  await expect(row.getByRole("cell", { name: "3", exact: true })).toBeVisible();

  const before = await manualTradeState(fixture);
  expect(before.accounts).toEqual([{ id: accountId, name: custodyName, currency: "ZMW", balance: "125.00" }]);
  expect(before.holdings).toMatchObject([{ id: holdingId, quantity: "3.00000000", cost_basis: "12.75" }]);
  expect(before.trades).toMatchObject([{ type: "buy", holding_id: holdingId, quantity: "3.00000000", amount: "12.75" }]);
  expect(before.lots).toMatchObject([{
    transaction_id: before.trades[0].id, holding_id: holdingId, quantity: "3.00000000", remaining_quantity: "3.00000000", cost_basis: "12.75",
  }]);
  expect(before.audits).toMatchObject([{ entity_id: before.trades[0].id, action: "CREATE" }]);
  expect(before.receipts).toEqual([]);
  expect(before.disposals).toEqual([]);
  expect(before.cash).toEqual([]);

  const acknowledgments: Array<{ status: number; body: unknown }> = [];
  const attempts: unknown[] = [];
  await page.route(url => url.origin === ownedOrigin && url.pathname === TRADES_PATH, async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    attempts.push(request.postDataJSON());
    if (attempts.length !== 1) return route.fallback();
    const owner = writeOwner();
    let response;
    try { response = await route.fetch({ maxRedirects: 0 }); }
    catch { return route.abort("blockedbyclient"); }
    const status = response.status();
    if ([301, 302, 303, 307, 308].includes(status)) return route.abort("blockedbyclient");
    if (status !== 201) {
      recordAcceptedWrite(owner, request, status);
      return route.fulfill({ response });
    }
    // The real signed route committed. Only its successful response is lost.
    const acknowledgment: { status: number; body: unknown } = { status, body: undefined };
    acknowledgments.push(acknowledgment);
    try {
      recordAcceptedWrite(owner, request, status);
      acknowledgment.body = await response.json().catch(() => undefined);
    } finally {
      await route.abort("failed");
    }
  });

  const date = "2026-01-21";
  await record.click();
  const dialog = page.getByRole("dialog", { name: "Record Transaction", exact: true });
  await dialog.getByRole("button", { name: "Sell", exact: true }).click();
  await dialog.getByLabel("Quantity", { exact: true }).fill("2");
  await dialog.getByLabel("Price per Share", { exact: true }).fill("5.25");
  await dialog.getByLabel("Trade fee", { exact: true }).fill("0.30");
  await dialog.getByLabel("Transaction Date", { exact: true }).fill(date);
  await dialog.getByRole("button", { name: "Record Sell", exact: true }).click();
  const retry = dialog.getByRole("button", { name: "Retry original trade", exact: true });
  await expect(retry).toBeVisible();
  expect(acknowledgments.map(acknowledgment => acknowledgment.status)).toEqual([201]);
  const { body } = acknowledgments[0];
  if (!isTradeAcknowledgment(body)) throw new Error("Accepted manual sale did not return a readable success envelope with a trade UUID");
  const acceptedTrade = body.data;
  expect(attempts).toEqual([{
    accountId, holdingId, securityId, currency: "ZMW", type: "sell", transactionDate: date,
    quantity: "2", price: "5.25", fees: "0.30", amount: "10.20",
    idempotencyKey: expect.stringMatching(UUID),
  }]);
  const original = attempts[0] as { idempotencyKey: string };

  // Read the server's durable result before the browser is able to retry.
  const committed = await manualTradeState(fixture);
  expect(committed.accounts).toEqual(before.accounts);
  expect(committed.cash).toEqual(before.cash);
  expect(committed.holdings).toMatchObject([{ id: holdingId, quantity: "1.00000000", cost_basis: "4.25" }]);
  expect(committed.trades.filter(trade => trade.type !== "sell")).toEqual(before.trades);
  expect(committed.trades.filter(trade => trade.type === "sell")).toMatchObject([{
    id: acceptedTrade.id, account_id: accountId, holding_id: holdingId, security_id: securityId,
    trade_date: date, currency: "ZMW", quantity: "2.00000000", price: "5.2500", fees: "0.30", amount: "10.20",
  }]);
  expect(committed.lots).toMatchObject([{ id: before.lots[0].id, transaction_id: before.trades[0].id,
    holding_id: holdingId, quantity: "3.00000000", remaining_quantity: "1.00000000", cost_basis: "12.75" }]);
  expect(committed.disposals).toMatchObject([{ sale_date: date,
    tax_lot_id: before.lots[0].id, holding_id: holdingId, transaction_id: acceptedTrade.id,
    quantity: "2.00000000", proceeds: "10.20", cost_basis: "8.50", realized_gain: "1.70",
  }]);
  expect(committed.audits.filter(audit => audit.entity_id !== acceptedTrade.id)).toEqual(before.audits);
  expect(committed.audits.filter(audit => audit.entity_id === acceptedTrade.id)).toMatchObject([{
    household_id: fixture.householdId, user_id: fixture.userId, action: "CREATE", details: {
      newValue: { type: "sell", accountId, holdingId, securityId, currency: "ZMW", transactionDate: date,
        quantity: "2.00000000", price: "5.2500", fees: "0.30", feesDeclared: true, amount: "10.20" },
    },
  }]);
  expect(committed.receipts).toEqual([{
    household_id: fixture.householdId, actor_user_id: fixture.userId, trade_id: acceptedTrade.id,
    idempotency_key: original.idempotencyKey, request_version: 1,
    request_digest: expect.stringMatching(/^[0-9a-f]{64}$/), result_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  }]);

  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  // Switch tabs to unmount the holding controls while keeping the signed app lifetime.
  await page.getByRole("tab", { name: "Allocation", exact: true }).click();
  await expect(page.getByRole("row", { includeHidden: true }).filter({ hasText: securityName })).toHaveCount(0);
  await page.getByRole("tab", { name: "Holdings", exact: true }).click();
  await expect(row.getByRole("cell", { name: "1", exact: true })).toBeVisible();
  await record.click();
  const frozen = dialog.getByRole("status");
  await expect(frozen.getByText(`Sell 2 shares at ZMW 5.25 on ${date}.`, { exact: true })).toBeVisible();
  await expect(frozen.getByText("Settlement ZMW 10.20, fee ZMW 0.30.", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Quantity", { exact: true })).toHaveCount(0);
  expect(attempts).toHaveLength(1);

  const [replay] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === ownedOrigin && url.pathname === TRADES_PATH && response.request().method() === "POST";
    }),
    retry.click(),
  ]);
  expect(replay.status()).toBe(200);
  expect((await replay.json()).data).toEqual(acceptedTrade);
  expect(attempts).toEqual([original, original]);
  await expect(dialog).toBeHidden();
  expect(await manualTradeState(fixture)).toEqual(committed);
});
