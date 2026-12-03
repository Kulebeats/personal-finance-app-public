import { randomUUID } from "node:crypto";
import type { Response } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";
import type { SipConfirmationAcknowledgment } from "../client/src/hooks/investments/sipOccurrenceApi";
import * as schema from "../shared/schema";
import { lockSipExecutionAuthorization } from "../server/services/investment/sipExecutionAuthorization";
import { materializeSipOccurrence } from "../server/services/investment/sipOccurrenceMaterialization";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { test, expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

test.use({ trace: "off", screenshot: "off", video: "off" });

const recurring = "/api/investments/recurring";
const confirmStatement: SubmitStep = {
  name: "sip-erasure-reference", method: "POST",
  path: /^\/api\/investments\/recurring\/[^/]+\/occurrences\/[^/]+\/confirm$/,
  corruptField: "brokerReference",
};

async function expectSigned(response: Response, actor: CompletionFixture) {
  expect(response.status()).toBe(200);
  const request = response.request();
  expect(await request.headerValue("x-capital-subject")).toBe(actor.userId);
  expect(await request.headerValue("x-capital-household")).toBe(actor.householdId);
  if (request.method() === "POST") expect(await request.headerValue("x-csrf-token")).toBeTruthy();
}

async function prerequisites(owner: CompletionFixture) {
  const memberId = randomUUID(), accountId = randomUUID(), securityId = randomUUID();
  const email = `sip-erasure-${memberId}@example.invalid`;
  const symbol = `ERASE${securityId.slice(0, 8)}`;
  const instrument = `Synthetic equity ${symbol}`;
  const custody = "Synthetic shared SIP custody";
  const dates = await withFixtureClient(async client => {
    await client.query(`insert into users (id,username,email,password_hash,timezone,email_verified)
      select $1,$2,$3,password_hash,timezone,true from users where id=$4`,
    [memberId, `member-${memberId}`, email, owner.userId]);
    await client.query("insert into household_members (household_id,user_id,role) values ($1,$2,'member')", [owner.householdId, memberId]);
    await client.query("insert into user_display_settings (user_id) values ($1)", [memberId]);
    await client.query("update households set time_zone='UTC' where id=$1", [owner.householdId]);
    await client.query(`insert into accounts (id,household_id,name,type,currency,is_private)
      values ($1,$2,$3,'investment','ZMW',false)`, [accountId, owner.householdId, custody]);
    await client.query(`insert into securities (id,symbol,name,type,currency,current_price)
      values ($1,$2,$3,'stock','ZMW',2)`, [securityId, symbol, instrument]);
    const { rows: [dates] } = await client.query<{ due: string; next: string }>(`
      select month_start::date::text as due, (month_start + interval '1 month')::date::text as next
      from (select date_trunc('month', current_timestamp at time zone 'UTC') as month_start) calendar`);
    return dates;
  });
  return { member: { ...owner, userId: memberId, email }, accountId, securityId, instrument, symbol, custody, dates };
}

async function financialRows(householdId: string, purchaseId: string) {
  return withFixtureClient(async client => (await client.query(`
    select to_jsonb(p) as purchase, to_jsonb(l) as lot, to_jsonb(proof) as proof
    from investment_transactions p
    left join tax_lots l on l.transaction_id=p.id and l.household_id=p.household_id
    left join investment_purchase_authorization_proofs proof on proof.purchase_id=p.id
    where p.household_id=$1 and p.id=$2`, [householdId, purchaseId])).rows);
}

testWithMutants("a remaining member opens closed SIP purchase history in a fresh session after erasure",
  { corrupt: [confirmStatement] }, async (page, _request, browser) => {
    const origin = loadTestTarget().server?.origin;
    if (!origin) throw new Error("SIP erasure history requires the marked owned browser origin");
    const matches = (method: string, path: string, state?: string) => (response: Response) => {
      const url = new URL(response.url());
      return url.origin === origin && url.pathname === path && response.request().method() === method &&
        (state === undefined || url.searchParams.get("state") === state);
    };
    const owner = await createCompletionFixture();
    const { member, accountId, securityId, instrument, symbol, custody, dates } = await prerequisites(owner);
    const { householdId } = owner;
    await signInAs(page, member).catch(() => {
      throw new Error("Erasing member sign-in failed.");
    });
    await page.goto("/investments?tab=recurring");
    await page.getByRole("button", { name: "Record plan", exact: true }).click();
    const setup = page.getByRole("dialog", { name: "Setup Recurring Investment", exact: true });
    await setup.getByRole("combobox", { name: "Custody account", exact: true }).click();
    await page.getByRole("option", { name: `${custody} (ZMW)`, exact: true }).click();
    await setup.getByRole("combobox", { name: "Instrument", exact: true }).click();
    await page.getByRole("option", { name: `${symbol} - ${instrument}`, exact: true }).click();
    await setup.getByLabel("Amount (ZMW)", { exact: true }).fill("10");
    await setup.getByLabel("Initial date", { exact: true }).fill(dates.due);
    const [created] = await Promise.all([page.waitForResponse(matches("POST", recurring)),
      setup.getByRole("button", { name: "Confirm Setup", exact: true }).click()]);
    await expectSigned(created, member);
    const { data: { id: planId } } = await created.json() as { data: { id: string } };
    await expect(setup).toBeHidden();

    // Materialize this signed plan through the locked writer scoped to one plan.
    await withFixtureClient(async client => {
      await drizzle(client, { schema }).transaction(async tx => {
        const authority = await lockSipExecutionAuthorization(tx, { id: planId, householdId }, new Date());
        if (!authority) throw new Error("Signed fixture plan could not be materialized");
        expect(await materializeSipOccurrence(tx, authority, dates.due, dates.next)).toBe(true);
      });
    });
    await page.getByRole("button", { name: "Details", exact: true }).click();
    const details = page.getByRole("dialog", { name: "Recurring plan details", exact: true });
    await details.getByRole("button", { name: `Review final statement for ${dates.due}`, exact: true }).click();
    const form = details.getByRole("form", { name: `Confirm final statement for ${dates.due}`, exact: true });
    const reference = `Synthetic erasure statement ${randomUUID()}`;
    await form.getByLabel("Final order outcome", { exact: true }).selectOption("filled");
    await form.getByLabel("Fill 1 execution date", { exact: true }).fill(dates.due);
    await form.getByLabel("Fill 1 quantity", { exact: true }).fill("5");
    await form.getByLabel("Fill 1 price (ZMW)", { exact: true }).fill("2");
    await form.getByLabel("Fill 1 fees (ZMW)", { exact: true }).fill("0");
    await form.getByLabel("Broker reference (optional)", { exact: true }).fill(reference);
    await form.getByLabel("I have the final broker statement", { exact: true }).check();
    const confirmed = await submitStep(page, confirmStatement,
      () => form.getByRole("button", { name: "Record final statement", exact: true }).click());
    const occurrences = `${recurring}/${planId}/occurrences`;
    expect(matches("POST", `${occurrences}/${dates.due}/confirm`)(confirmed)).toBe(true);
    await expectSigned(confirmed, member);
    await readBack(confirmStatement, reference, {
      receipt: () => storedValue(`select broker_reference as value from investment_sip_confirmations
        where household_id=$1 and plan_id=$2 and original_due_date=$3 and actor_user_id=$4`,
      [householdId, planId, dates.due, member.userId]),
    });
    const { data: { occurrence } } = await confirmed.json() as SipConfirmationAcknowledgment;
    expect(occurrence.result.fills).toHaveLength(1);
    const { purchaseId } = occurrence.result.fills[0];
    await expect(details.getByRole("table", { name: "Recorded actual fills" })).toBeVisible();
    const before = await financialRows(householdId, purchaseId);
    expect(before).toMatchObject([{
      purchase: { id: purchaseId, household_id: householdId, account_id: accountId, security_id: securityId,
        type: "buy", currency: "ZMW", transaction_date: dates.due, amount: 10, linked_transaction_id: null },
      lot: { transaction_id: purchaseId, acquired_date: dates.due, quantity: 5, remaining_quantity: 5, cost_basis: 10 },
    }]);
    expect(before[0].proof).toEqual({ purchase_id: purchaseId, author_user_id: member.userId,
      authorized_at: expect.any(String), authorization_contract_version: 2, authorized_frequency: "monthly",
      authorized_initial_date: dates.due, authorized_terms_digest: expect.stringMatching(/^[0-9a-f]{64}$/) });

    await page.goto("/settings/security");
    await page.getByRole("button", { name: "Delete my account", exact: true }).click();
    const removal = page.getByRole("dialog", { name: "Delete your account permanently?" });
    await removal.getByLabel("Current password", { exact: true }).fill(member.password).catch(() => {
      throw new Error("Account erasure password entry failed.");
    });
    await removal.getByLabel("Type DELETE to confirm", { exact: true }).fill("DELETE");
    const erase = matches("POST", "/api/settings/account/delete");
    const [challenge] = await Promise.all([page.waitForResponse(erase),
      removal.getByRole("button", { name: "Permanently delete account", exact: true }).click()]);
    expect(challenge.status()).toBe(401);
    expect(await challenge.json()).toMatchObject({ error: { code: "STEP_UP_REQUIRED" }, level: "DESTRUCTIVE" });
    const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
    await stepUp.getByLabel("Password", { exact: true }).fill(member.password).catch(() => {
      throw new Error("Erasure step-up password entry failed.");
    });
    const [erased] = await Promise.all([page.waitForResponse(erase),
      stepUp.getByRole("button", { name: "Confirm", exact: true }).click()]);
    await expectSigned(erased, member);
    await expect(page).toHaveURL("/login");

    const fresh = await browser.newContext({ baseURL: origin, timezoneId: "Africa/Lusaka" });
    try {
      expect((await fresh.cookies(origin)).length).toBe(0);
      const viewer = await fresh.newPage();
      await signInAs(viewer, owner).catch(() => {
        throw new Error("Surviving member sign-in failed.");
      });
      await viewer.goto("/investments");
      const holdings = viewer.getByRole("table", { name: "Holdings", exact: true });
      const holding = holdings.getByRole("row").filter({ has: viewer.getByText(instrument, { exact: true }) });
      const column = (name: string) => holdings.getByRole("columnheader", { name, exact: true })
        .evaluate(header => (header as HTMLTableCellElement).cellIndex);
      const cells = holding.getByRole("cell");
      await expect(cells.nth(await column("Quantity"))).toHaveText("5");
      await expect(cells.nth(await column("Value"))).toHaveText("K10.00");
      await viewer.getByRole("tab", { name: "Recurring", exact: true }).click();
      await viewer.getByRole("button", { name: "Details", exact: true }).click();
      const reopened = viewer.getByRole("dialog", { name: "Recurring plan details", exact: true });
      const history = reopened.getByRole("region", { name: "Scheduled purchase confirmations" });
      const [closed] = await Promise.all([viewer.waitForResponse(matches("GET", occurrences, "closed")),
        history.getByRole("button", { name: "Closed", exact: true }).click()]);
      await expectSigned(closed, owner);
      expect(await closed.json()).toEqual({ success: true,
        data: [{ planId, scheduledDate: dates.due, state: "closed", detailsAvailable: false }],
        pagination: { hasMore: false, nextBefore: null } });
      const row = history.getByRole("article");
      await expect(row).toHaveCount(1);
      await expect(row.getByText(`Scheduled ${dates.due}`, { exact: true })).toBeVisible();
      await expect(row.getByText("Closed", { exact: true })).toBeVisible();
      await expect(reopened.getByText("Inactive", { exact: true })).toBeVisible();
      await expect(history.getByRole("table", { name: "Recorded actual fills" })).toHaveCount(0);
      await expect(history.getByRole("button", { name: /review final statement|resume original confirmation|retry original confirmation/i })).toHaveCount(0);
    } finally {
      await fresh.close();
    }

    const closure = await withFixtureClient(async client => (await client.query(`
      select to_jsonb(f) as fence,
        exists (select 1 from investment_sip_occurrences o where o.plan_id=f.plan_id and o.original_due_date=f.original_due_date) as occurrence_remains,
        exists (select 1 from investment_sip_confirmations c where c.plan_id=f.plan_id and c.original_due_date=f.original_due_date) as receipt_remains,
        exists (select 1 from investment_sip_confirmed_fills where purchase_id=$3) as fill_remains
      from investment_sip_occurrence_fences f where f.plan_id=$1 and f.original_due_date=$2`, [planId, dates.due, purchaseId])).rows);
    expect(closure).toEqual([{ fence: { plan_id: planId, original_due_date: dates.due, terminal: true },
      occurrence_remains: false, receipt_remains: false, fill_remains: false }]);
    expect(await financialRows(householdId, purchaseId)).toEqual(before);
  });
