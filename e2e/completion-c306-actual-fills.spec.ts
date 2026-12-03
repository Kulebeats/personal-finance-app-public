import { randomUUID } from "node:crypto";
import type { Request, Response, Route } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../shared/schema";
import { lockSipExecutionAuthorization } from "../server/services/investment/sipExecutionAuthorization";
import { materializeSipOccurrence } from "../server/services/investment/sipOccurrenceMaterialization";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { test, expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue } from "./utils/observe";
import { isMutationRun } from "./utils/read-back";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { recordAcceptedWrite, writeOwner } from "./utils/write-ledger";

// Use the guarded completion profile and line reporter for the signed session.
test.use({ trace: "off", screenshot: "off", video: "off" });

const recurring = "/api/investments/recurring";
const recordFills: SubmitStep = { name: "sip-final-statement", method: "POST",
  path: /^\/api\/investments\/recurring\/[^/]+\/occurrences\/[^/]+\/confirm$/, corruptField: "fills.1.fees" };
const custody = "Synthetic final statement custody";
const reference = "Synthetic broker statement C306";

type Fill = { executionDate: string; quantity: string; price: string; fees: string };
type RecordedFill = Fill & { fillIndex: number; purchaseId: string; amount: string };
type Acknowledgement = { data: { operationId: string; occurrence: { result: { fills: RecordedFill[] } } } };

async function expectSigned(request: Request, memberId: string, householdId: string) {
  expect(await request.headerValue("x-capital-subject")).toBe(memberId);
  expect(await request.headerValue("x-capital-household")).toBe(householdId);
  if (request.method() === "POST") expect(Boolean(await request.headerValue("x-csrf-token"))).toBe(true);
}

async function prerequisites() {
  const owner = await createCompletionFixture();
  const { householdId } = owner;
  const memberId = randomUUID(), accountId = randomUUID(), securityId = randomUUID();
  const symbol = `C306${securityId.slice(0, 8)}`;
  const instrument = `Synthetic statement equity ${symbol}`;
  const email = `fills-${memberId}@example.invalid`;
  const dates = await withFixtureClient(async client => {
    await client.query(`insert into users(id,username,email,password_hash,timezone,email_verified)
      select $1,$2,$3,password_hash,timezone,true from users where id=$4`,
    [memberId, `member-${memberId}`, email, owner.userId]);
    await client.query("insert into household_members(household_id,user_id,role) values($1,$2,'member')", [householdId, memberId]);
    await client.query("insert into user_display_settings(user_id) values($1)", [memberId]);
    await client.query("update households set time_zone='UTC' where id=$1", [householdId]);
    await client.query(`insert into accounts(id,household_id,name,type,currency,balance,initial_balance,is_private)
      values($1,$2,$3,'investment','ZMW',125,125,false)`, [accountId, householdId, custody]);
    await client.query("insert into securities(id,symbol,name,type,currency,current_price) values($1,$2,$3,'stock','ZMW',2)",
      [securityId, symbol, instrument]);
    const { rows: [row] } = await client.query<{ scheduled: string; earlier: string; next: string }>(`
      select month_start::date::text as scheduled, (month_start::date-1)::text as earlier,
        (month_start+interval '1 month')::date::text as next
      from (select date_trunc('month', current_timestamp at time zone 'UTC') as month_start) calendar`);
    return row;
  });
  return { member: { ...owner, userId: memberId, email }, householdId, accountId, securityId, symbol, instrument, dates };
}

async function financialFrame(householdId: string, planId: string, actorId: string) {
  return withFixtureClient(async client => {
    const home = [householdId];
    const accounts = (await client.query(`select id,currency,balance::text,initial_balance::text from accounts
      where household_id=$1 order by id`, home)).rows;
    const cash = (await client.query("select id from transactions where household_id=$1 order by id", home)).rows;
    const plans = (await client.query(`select to_jsonb(p) as plan,to_jsonb(g) as grant from recurring_investments p
      join investment_plan_authorizations g on g.id=p.current_authorization_id
      where p.id=$1 and p.household_id=$2`, [planId, householdId])).rows;
    const holdings = (await client.query(`select id,account_id,security_id,quantity::text,cost_basis::text
      from holdings where household_id=$1 order by id`, home)).rows;
    const purchases = (await client.query(`select id,holding_id,account_id,security_id,type,currency,transaction_date::text,
      quantity::text,price::text,fees::text,amount::text,linked_transaction_id
      from investment_transactions where household_id=$1 order by transaction_date,id`, home)).rows;
    const lots = (await client.query(`select transaction_id,holding_id,acquired_date::text,quantity::text,
      remaining_quantity::text,cost_basis::text from tax_lots where household_id=$1 order by acquired_date,id`, home)).rows;
    const closure = (await client.query(`select c.id,c.operation_id,c.actor_user_id,c.fill_count,c.outcome,c.broker_reference,
      o.state,o.occurrence_revision,f.terminal from investment_sip_occurrences o
      join investment_sip_occurrence_fences f using(plan_id,original_due_date)
      left join investment_sip_confirmations c using(plan_id,original_due_date)
      where o.plan_id=$1 and o.household_id=$2`, [planId, householdId])).rows;
    const audits = (await client.query(`select user_id,household_id,action,entity_type,entity_id,details from audit_logs
      where user_id=$1 and entity_type in ('investment_transaction','investment_sip_confirmation') order by id`, [actorId])).rows;
    return { accounts, cash, plans, holdings, purchases, lots, closure, audits };
  });
}

testWithMutants("records two final-statement SIP fills, retries the original confirmation and reloads the closure",
  { corrupt: [recordFills] }, async page => {
    const origin = loadTestTarget().server?.origin;
    if (!origin) throw new Error("SIP confirmation requires the marked owned browser origin");
    const { member, householdId, accountId, securityId, symbol, instrument, dates } = await prerequisites();
    const { userId } = member;
    const signed = (request: Request) => expectSigned(request, userId, householdId);
    const matches = (method: string, path: string, state?: string) => (response: Response) => {
      const url = new URL(response.url());
      return url.origin === origin && url.pathname === path && response.request().method() === method &&
        (state === undefined || url.searchParams.get("state") === state);
    };
    const tab = page.getByRole("tab", { name: "Recurring", exact: true });
    const details = page.getByRole("dialog", { name: "Recurring plan details", exact: true });
    const openDetails = () => page.getByRole("button", { name: "Details", exact: true }).click();

    await signInAs(page, member).catch(() => { throw new Error("Synthetic member could not sign in"); });
    await page.goto("/investments");
    await tab.click();
    await page.getByRole("button", { name: "Record plan", exact: true }).click();
    const setup = page.getByRole("dialog", { name: "Setup Recurring Investment", exact: true });
    await setup.getByRole("combobox", { name: "Custody account", exact: true }).click();
    await page.getByRole("option", { name: `${custody} (ZMW)`, exact: true }).click();
    await setup.getByRole("combobox", { name: "Instrument", exact: true }).click();
    await page.getByRole("option", { name: `${symbol} - ${instrument}`, exact: true }).click();
    await setup.getByLabel("Amount (ZMW)", { exact: true }).fill("10");
    await setup.getByLabel("Initial date", { exact: true }).fill(dates.scheduled);
    const [created] = await Promise.all([page.waitForResponse(matches("POST", recurring)),
      setup.getByRole("button", { name: "Confirm Setup", exact: true }).click()]);
    expect(created.status()).toBe(200);
    await signed(created.request());
    const { data: { id: planId } } = await created.json() as { data: { id: string } };
    await expect(setup).toBeHidden();

    // Materialize only this signed plan through the real locked writer. The global
    // cron door also acts on other fixtures and is covered by signed server tests.
    await withFixtureClient(async client => {
      await drizzle(client, { schema }).transaction(async tx => {
        const authority = await lockSipExecutionAuthorization(tx, { id: planId, householdId }, new Date());
        if (!authority) throw new Error("Fixture SIP was not eligible for materialization");
        expect(await materializeSipOccurrence(tx, authority, dates.scheduled, dates.next)).toBe(true);
      });
    });
    const snapshot = () => financialFrame(householdId, planId, userId);
    const before = await snapshot();
    expect(before).toMatchObject({ accounts: [{ id: accountId, currency: "ZMW", balance: "125.00", initial_balance: "125.00" }],
      cash: [], holdings: [], purchases: [], lots: [], audits: [],
      plans: [{ plan: { next_execution_date: dates.next, frequency: "monthly", amount: 10, currency: "ZMW", is_active: true },
        grant: { author_user_id: userId, initial_execution_date: dates.scheduled } }],
      closure: [{ state: "pending", occurrence_revision: 0, terminal: false, id: null }] });

    const occurrences = `${recurring}/${planId}/occurrences`;
    const confirm = `${occurrences}/${dates.scheduled}/confirm`;
    const [pending] = await Promise.all([page.waitForResponse(matches("GET", occurrences, "pending")), openDetails()]);
    expect(pending.status()).toBe(200);
    await signed(pending.request());
    await details.getByRole("button", { name: `Review final statement for ${dates.scheduled}`, exact: true }).click();
    const form = details.getByRole("form", { name: `Confirm final statement for ${dates.scheduled}`, exact: true });
    const fills: Fill[] = [
      { executionDate: dates.earlier, quantity: "2.00000000", price: "2.3450", fees: "0.11" },
      { executionDate: dates.scheduled, quantity: "1.50000000", price: "3.1000", fees: "0.22" },
    ];
    await form.getByLabel("Final order outcome", { exact: true }).selectOption("filled");
    await form.getByRole("button", { name: "Add actual fill", exact: true }).click();
    for (const [index, fill] of fills.entries()) {
      const label = `Fill ${index + 1}`;
      await form.getByLabel(`${label} execution date`, { exact: true }).fill(fill.executionDate);
      await form.getByLabel(`${label} quantity`, { exact: true }).fill(fill.quantity);
      await form.getByLabel(`${label} price (ZMW)`, { exact: true }).fill(fill.price);
      await form.getByLabel(`${label} fees (ZMW)`, { exact: true }).fill(fill.fees);
    }
    await form.getByLabel("Broker reference (optional)", { exact: true }).fill(reference);
    const submit = form.getByRole("button", { name: "Record final statement", exact: true });
    await expect(submit).toBeDisabled();
    await form.getByLabel("I have the final broker statement", { exact: true }).check();
    await expect(form.getByText("Actual total: ZMW 9.67. Difference from plan: -0.33.", { exact: true })).toBeVisible();

    let response: Response;
    if (isMutationRun()) {
      // The mutated write must reach the readback before the app rejects its changed acknowledgement.
      response = await submitStep(page, recordFills, () => submit.click());
    } else {
      const matcher = (url: URL) => url.origin === origin && url.pathname === confirm;
      let lost: { request: Request; acknowledgement: Acknowledgement } | undefined;
      const discard = async (route: Route) => {
        const request = route.request();
        if (request.method() !== "POST" || lost) return route.fallback();
        const owner = writeOwner();
        const upstream = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
        recordAcceptedWrite(owner, request, upstream.status());
        if (upstream.status() >= 300 && upstream.status() < 400) return route.abort("blockedbyclient");
        if (upstream.status() !== 200) return route.fulfill({ response: upstream });
        lost = { request, acknowledgement: await upstream.json() as Acknowledgement };
        await route.abort("failed");
      };
      const retry = form.getByRole("button", { name: "Retry original confirmation", exact: true });
      await page.route(matcher, discard);
      try {
        await submit.click();
        await expect(retry).toBeVisible();
      } finally {
        await page.unroute(matcher, discard);
      }
      if (!lost) throw new Error("No successful upstream acknowledgement was discarded");
      await signed(lost.request);
      await expect(form.getByLabel("Fill 2 fees (ZMW)", { exact: true })).toBeDisabled();
      await expect(form.getByLabel("Broker reference (optional)", { exact: true })).toHaveValue(reference);
      const committed = await snapshot();
      expect(committed.purchases).toHaveLength(2);
      expect(committed.closure).toMatchObject([{ operation_id: lost.acknowledgement.data.operationId, terminal: true }]);
      response = await submitStep(page, recordFills, () => retry.click());
      expect(response.request().postData()).toBe(lost.request.postData());
      expect(await response.json()).toEqual(lost.acknowledgement);
      expect(await snapshot()).toEqual(committed);
    }

    expect(new URL(response.url()).origin).toBe(origin);
    expect(new URL(response.url()).pathname).toBe(confirm);
    expect(response.status()).toBe(200);
    await signed(response.request());
    const acknowledgement = await response.json() as Acknowledgement;
    const { operationId, occurrence } = acknowledgement.data;
    const { fills: recorded } = occurrence.result;
    const after = await snapshot();
    await readBack(recordFills, fills[1].fees, {
      acknowledgement: async () => recorded[1].fees,
      purchase: async () => responseValue(after.purchases.find(row => row.id === recorded[1].purchaseId)?.fees, "stored second fill fee"),
    });
    expect(operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(response.request().postDataJSON()).toEqual({ operationId, expectedRevision: 0, finalStatement: true,
      outcome: "filled", brokerReference: reference, fills });
    expect(occurrence).toEqual({ planId, scheduledDate: dates.scheduled, state: "closed", detailsAvailable: true, occurrenceRevision: 1,
      planned: { accountId, securityId, amount: "10.00", currency: "ZMW", authorizedFrequency: "monthly", authorizedInitialDate: dates.scheduled },
      result: { outcome: "filled", totals: { grossAmount: "9.34", fees: "0.33", amount: "9.67" },
        fills: fills.map((fill, index) => ({ ...fill, fillIndex: index, purchaseId: expect.any(String), amount: ["4.80", "4.87"][index] })) } });
    expect(new Set(recorded.map(fill => fill.purchaseId)).size).toBe(2);
    expect(after.holdings).toEqual([{ id: expect.any(String), account_id: accountId, security_id: securityId,
      quantity: "3.50000000", cost_basis: "9.67" }]);
    const { id: holdingId } = after.holdings[0];
    expect(after.purchases).toEqual(recorded.map(fill => ({ id: fill.purchaseId, holding_id: holdingId, account_id: accountId,
      security_id: securityId, type: "buy", currency: "ZMW", transaction_date: fill.executionDate, quantity: fill.quantity,
      price: fill.price, fees: fill.fees, amount: fill.amount, linked_transaction_id: null })));
    expect(after.lots).toEqual(recorded.map(fill => ({ transaction_id: fill.purchaseId, holding_id: holdingId,
      acquired_date: fill.executionDate, quantity: fill.quantity, remaining_quantity: fill.quantity, cost_basis: fill.amount })));
    expect(after.closure).toEqual([{ id: expect.any(String), operation_id: operationId, actor_user_id: userId, fill_count: 2,
      outcome: "filled", broker_reference: reference, state: "closed", occurrence_revision: 1, terminal: true }]);
    expect(after.audits).toHaveLength(3);
    expect(after.audits).toEqual(expect.arrayContaining([
      ...recorded.map(fill => ({ user_id: userId, household_id: householdId, action: "CREATE", entity_type: "investment_transaction",
        entity_id: fill.purchaseId, details: { newValue: { type: "buy", accountId, holdingId, securityId, quantity: fill.quantity,
          amount: fill.amount, currency: "ZMW", transactionDate: fill.executionDate, price: fill.price, fees: fill.fees, feesDeclared: true } } })),
      { user_id: userId, household_id: null, action: "CREATE", entity_type: "investment_sip_confirmation", entity_id: after.closure[0].id,
        details: { authorizationEvent: "sip_final_confirmation_v1", requestVersion: 1 } },
    ]));
    expect(after.accounts).toEqual(before.accounts);
    expect(after.cash).toEqual(before.cash);
    expect(after.plans).toEqual(before.plans);

    await expect(details.getByRole("heading", { name: "Final filled", exact: true })).toBeVisible();
    await page.reload();
    await tab.click();
    await openDetails();
    await expect(details.getByText("No pending scheduled purchases.", { exact: true })).toBeVisible();
    const [reloaded] = await Promise.all([page.waitForResponse(matches("GET", occurrences, "closed")),
      details.getByRole("button", { name: "Closed", exact: true }).click()]);
    expect(reloaded.status()).toBe(200);
    await signed(reloaded.request());
    expect(await reloaded.json()).toEqual({ success: true, data: [occurrence], pagination: { hasMore: false, nextBefore: null } });
    const table = details.getByRole("table", { name: "Recorded actual fills" });
    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    for (const [index, fill] of recorded.entries()) {
      await expect(rows.nth(index).getByRole("cell")).toHaveText([fill.executionDate, fill.quantity, fill.price, fill.fees, fill.amount]);
    }
  });
