import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const GENERAL = "/api/household/general";
const RENAME: SubmitStep = { name: "household-rename", method: "PUT", path: GENERAL, corruptField: "name" };
const CURRENCY = "USD";
const FISCAL_MONTH = 7;

type HouseholdWire = { success: boolean; data: {
  household: { id: string; name: string; currency: string; fiscalYearStartMonth: number | null };
} };

testWithMutants("a household owner renames it without changing the currency or fiscal year", {
  corrupt: [RENAME],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const { rows } = await withFixtureClient(client => client.query<{ name: string }>(`UPDATE households
    SET currency=$2, fiscal_year_start_month=$3 WHERE id=$1
      AND NOT EXISTS (SELECT 1 FROM transactions WHERE household_id=$1) RETURNING name`,
  [fixture.householdId, CURRENCY, FISCAL_MONTH]));
  expect(rows).toHaveLength(1);
  const initialName = rows[0].name;
  const newName = `Synthetic household ${randomUUID()}`;
  const context = { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId };
  const retained = { currency: CURRENCY, fiscalYearStartMonth: FISCAL_MONTH };

  await signInAs(page, fixture);
  const session = await page.request.get("/api/auth/session");
  expect(session.status()).toBe(200);
  expect(await session.json()).toMatchObject({ success: true, data: {
    state: "ready", subject: { id: fixture.userId }, household: { id: fixture.householdId, role: "owner" },
  } });
  const url = new URL(GENERAL, page.url()).href;
  let updates = 0;
  page.on("request", request => { if (request.url() === url && request.method() === "PUT") updates += 1; });
  await page.goto("/settings/household");
  const name = page.getByRole("textbox", { name: "Household Name", exact: true });
  const currency = page.getByRole("combobox", { name: "Select primary currency", exact: true });
  const fiscalMonth = page.getByRole("combobox", { name: "Select fiscal year start month", exact: true });
  const save = page.getByRole("button", { name: "Update Household", exact: true });
  await expect(name).toHaveValue(initialName);
  await expect(currency).toContainText("USD");
  await expect(fiscalMonth).toHaveText("July");
  await name.fill(newName);
  await expect(save).toBeEnabled();

  const saved = await submitStep(page, RENAME, () => save.click());
  expect(saved.status()).toBe(200);
  expect(saved.url()).toBe(url);
  expect(saved.request().headers()).toMatchObject(context);
  const acknowledged = await saved.json() as HouseholdWire;
  let verified: HouseholdWire["data"]["household"] | undefined;
  await readBack(RENAME, newName, {
    put: async () => {
      expect(acknowledged.success).toBe(true);
      expect(acknowledged.data.household.id).toBe(fixture.householdId);
      return responseValue(acknowledged.data.household.name, "name");
    },
    api: async () => {
      const response = await page.request.get(url, { headers: { ...context, "Cache-Control": "no-cache" } });
      expect(response.status()).toBe(200);
      const body = await response.json() as HouseholdWire;
      expect(body.success).toBe(true);
      verified = body.data.household;
      expect(verified.id).toBe(fixture.householdId);
      return responseValue(verified.name, "name");
    },
    database: () => storedValue("SELECT name AS value FROM households WHERE id=$1", [fixture.householdId]),
  });

  expect(saved.request().postDataJSON()).toEqual({ name: newName });
  expect(acknowledged.data.household).toMatchObject(retained);
  expect(verified).toMatchObject(retained);
  const stored = await withFixtureClient(async client => ({
    household: (await client.query("SELECT name, currency, fiscal_year_start_month FROM households WHERE id=$1",
      [fixture.householdId])).rows,
    audit: (await client.query(`SELECT user_id, household_id, entity_id, details FROM audit_logs
      WHERE household_id=$1 AND entity_id=$1 AND entity_type='household_preferences' AND action='UPDATE'`,
    [fixture.householdId])).rows,
  }));
  expect(stored.household).toEqual([{ name: newName, currency: CURRENCY, fiscal_year_start_month: FISCAL_MONTH }]);
  expect(stored.audit).toMatchObject([{
    user_id: fixture.userId, household_id: fixture.householdId, entity_id: fixture.householdId,
    details: { action: "settings_update", oldValue: { name: initialName, ...retained }, newValue: { name: newName } },
  }]);
  expect(stored.audit[0].details.newValue).toEqual({ name: newName });

  await page.reload();
  await expect(name).toHaveValue(newName);
  await expect(currency).toContainText("USD");
  await expect(fiscalMonth).toHaveText("July");
  await expect(save).toBeDisabled();
  expect(updates).toBe(1);
});
