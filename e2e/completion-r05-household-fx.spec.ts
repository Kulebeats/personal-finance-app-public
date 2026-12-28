import type { APIResponse, Response } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { selectRadixOption } from "./utils/locators";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const FX_PATH = "/api/investments/fx-rates";
const HOUSEHOLD_PATH = "/settings/household";
const FROM = "EUR";
const TO = "ZMW";
const DATE = "2026-02-11";
const THROUGH = "2026-02-14";
const PERIOD_TEXT = "from Feb 11, 2026 to Feb 14, 2026";
const RATE = "29.12345670";
const MUTATED_RATE = "29.12345671";
const PAIR_QUERY = `from=${FROM}&to=${TO}`;

const SAVE_RATE: SubmitStep = {
  name: "household-fx-rate",
  method: "POST",
  path: FX_PATH,
  corruptField: "rate",
  // Both strings have the allowed eight decimal places and differ in the last digit.
  corruptWith: (value) => value === RATE ? MUTATED_RATE : undefined,
};

interface ListedRate {
  id: string;
  fromCurrency: string;
  toCurrency: string;
  rate: string;
  date: string;
  validThrough: string | null;
  source: string;
  scope: "household" | "shared";
}

const identityHeaders = ({ userId, householdId }: CompletionFixture) => ({
  "x-capital-subject": userId,
  "x-capital-household": householdId,
});

async function listBody(response: Response | APIResponse): Promise<ListedRate[]> {
  expect(response.status()).toBe(200);
  const { success, data } = await response.json() as { success: boolean; data: ListedRate[] };
  expect(success).toBe(true);
  expect(data).toEqual(expect.any(Array));
  return data;
}

async function signedRates(page: Page, fixture: CompletionFixture, householdOnly = true) {
  const url = `${new URL(page.url()).origin}${FX_PATH}?${PAIR_QUERY}${householdOnly ? "&scope=household" : ""}`;
  return listBody(await page.request.get(url, {
    headers: { ...identityHeaders(fixture), "Cache-Control": "no-cache" },
    maxRedirects: 0,
  }));
}

async function mountedRates(page: Page, fixture: CompletionFixture, navigate: () => Promise<unknown>) {
  const url = `${new URL(page.url()).origin}${FX_PATH}?scope=household&to=${TO}`;
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url() === url && response.request().method() === "GET"),
    navigate(),
  ]);
  expect(response.request().headers()).toMatchObject(identityHeaders(fixture));
  await expect(page.getByRole("heading", { name: "Exchange rates", exact: true })).toBeVisible();
  return listBody(response);
}

async function storedState(householdIds: string[]) {
  return withFixtureClient(async client => {
    const { rows: rates } = await client.query(
      `SELECT id, household_id, actor_user_id, from_currency, to_currency,
         effective_date::text AS effective_date, valid_through::text AS valid_through,
         rate::text AS rate, scale(rate) AS rate_scale, source
       FROM household_fx_rate_overrides WHERE household_id = ANY($1::uuid[])`,
      [householdIds],
    );
    const { rows: audits } = await client.query(
      `SELECT household_id, user_id, entity_id, action, details
       FROM audit_logs WHERE household_id = ANY($1::uuid[]) AND entity_type = 'fx_rate'`,
      [householdIds],
    );
    return { rates, audits };
  });
}

testWithMutants("a household exchange rate persists only for the household that confirmed it", {
  corrupt: [SAVE_RATE],
}, async (page, _request, browser) => {
  const owner = await createCompletionFixture();
  const otherOwner = await createCompletionFixture();
  const householdIds = [owner.householdId, otherOwner.householdId];
  expect(owner.householdId).not.toBe(otherOwner.householdId);
  expect(await storedState(householdIds)).toEqual({ rates: [], audits: [] });

  await signInAs(page, owner);
  const origin = new URL(page.url()).origin;
  const posts: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === FX_PATH) posts.push(request.url());
  });
  expect(await mountedRates(page, owner, () => page.goto(HOUSEHOLD_PATH))).toEqual([]);
  await expect(page.getByText("No rates saved yet.", { exact: true })).toBeVisible();

  const addRate = page.getByRole("button", { name: "Add rate", exact: true });
  const form = page.locator("form").filter({ has: addRate });
  const currency = form.getByRole("combobox", { name: "Currency", exact: true });
  const rate = form.getByLabel(`1 ${FROM} in ${TO}`, { exact: true });
  const firstDay = form.getByLabel("First day", { exact: true });
  const lastDay = form.getByLabel("Last day", { exact: true });
  await expect(addRate).toBeEnabled();
  await selectRadixOption(page, currency, "Euro (EUR)");
  await rate.fill(RATE);
  await firstDay.fill(DATE);
  await lastDay.fill(THROUGH);
  await addRate.click();
  const confirm = page.getByRole("alertdialog", { name: "Save this exchange rate?", exact: true });
  const displayedRate = `1 ${FROM} = ${RATE} ${TO}`;
  await expect(confirm).toContainText(`${displayedRate} ${PERIOD_TEXT}.`);
  expect(posts).toEqual([]);

  const created = await submitStep(page, SAVE_RATE, () => confirm.getByRole("button", { name: "Save rate", exact: true }).click());
  expect(created.status()).toBe(201);
  expect(created.url()).toBe(`${origin}${FX_PATH}`);
  expect(created.request().headers()).toMatchObject(identityHeaders(owner));
  const { success, data: saved } = await created.json() as { success: boolean; data: { id: string; rate: string } };
  expect(success).toBe(true);
  expect(saved.id).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);

  // A valid wrong rate can fail client acknowledgement. Observe what was saved before waiting for the UI.
  await readBack(SAVE_RATE, RATE, {
    reply: async () => responseValue(saved.rate, "created rate"),
    "signed household list": async () => responseValue(
      (await signedRates(page, owner)).find(row => row.id === saved.id)?.rate, "listed rate",
    ),
    db: () => storedValue(
      "SELECT rate::text AS value FROM household_fx_rate_overrides WHERE household_id = $1 AND id = $2",
      [owner.householdId, saved.id],
    ),
  });

  const pair = { fromCurrency: FROM, toCurrency: TO };
  expect(created.request().postDataJSON()).toEqual({ ...pair, rate: RATE, date: DATE, validThrough: THROUGH });
  expect(saved).toMatchObject({
    ...pair, householdId: owner.householdId, actorUserId: owner.userId,
    rate: RATE, effectiveDate: DATE, validThrough: THROUGH, source: "manual",
  });
  const listed = {
    id: saved.id, ...pair, rate: RATE, date: DATE, validThrough: THROUGH, scope: "household", source: "manual",
  };
  const recorded = await storedState(householdIds);
  expect(recorded).toEqual({
    rates: [{
      id: saved.id, household_id: owner.householdId, actor_user_id: owner.userId, from_currency: FROM,
      to_currency: TO, effective_date: DATE, valid_through: THROUGH, rate: RATE, rate_scale: 8, source: "manual",
    }],
    audits: [{
      household_id: owner.householdId, user_id: owner.userId, entity_id: saved.id, action: "CREATE",
      details: { rateScope: "household", newValue: { ...pair, rate: RATE, date: DATE, validThrough: THROUGH, source: "manual" } },
    }],
  });

  expect(await mountedRates(page, owner, () => page.reload())).toEqual([listed]);
  const rows = page.getByRole("list", { name: "Saved exchange rates", exact: true }).getByRole("listitem");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByText(displayedRate, { exact: true })).toBeVisible();
  await expect(rows.first().getByText(PERIOD_TEXT, { exact: true })).toBeVisible();

  // Start on the last saved day to cover the inclusive overlap boundary.
  await expect(addRate).toBeEnabled();
  await selectRadixOption(page, currency, "Euro (EUR)");
  await rate.fill("31.12345670");
  await firstDay.fill(THROUGH);
  await lastDay.fill("2026-02-16");
  await addRate.click();
  await expect(form.getByRole("alert")).toHaveText(`You already have a ${FROM} rate ${PERIOD_TEXT}. Choose days outside it.`);
  await expect(confirm).toHaveCount(0);
  expect(await signedRates(page, owner)).toEqual([listed]);

  const otherContext = await browser.newContext({ baseURL: origin, timezoneId: "Africa/Lusaka" });
  try {
    const otherPage = await otherContext.newPage();
    await signInAs(otherPage, otherOwner);
    expect(await mountedRates(otherPage, otherOwner, () => otherPage.goto(HOUSEHOLD_PATH))).toEqual([]);
    await expect(otherPage.getByText("No rates saved yet.", { exact: true })).toBeVisible();
    await expect(otherPage.getByText(displayedRate, { exact: true })).toHaveCount(0);
    expect(await signedRates(otherPage, otherOwner)).toEqual([]);
    const visible = await signedRates(otherPage, otherOwner, false);
    expect(visible.every(row => row.scope === "shared" && row.id !== saved.id)).toBe(true);
  } finally {
    await otherContext.close();
  }

  expect(await storedState(householdIds)).toEqual(recorded);
  expect(posts).toEqual([`${origin}${FX_PATH}`]);
});
