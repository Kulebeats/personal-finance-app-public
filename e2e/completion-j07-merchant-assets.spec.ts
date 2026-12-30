import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const UUID = "[0-9a-f-]+";
const merchantPath = (rest = "") => new RegExp(`^/api/merchants/${UUID}${rest}$`);
/** Its corrupt mutant saves another alias than the one typed. */
const ALIAS: SubmitStep = { name: "merchant-alias", method: "POST", path: merchantPath("/aliases"), corruptField: "aliasName" };
const UNALIAS: SubmitStep = { name: "merchant-alias-remove", method: "DELETE", path: merchantPath(`/aliases/${UUID}`) };
const UPLOAD: SubmitStep = { name: "merchant-logo-upload", method: "POST", path: merchantPath("/logo") };
const REMOVE_LOGO: SubmitStep = { name: "merchant-logo-remove", method: "DELETE", path: merchantPath("/logo") };
const SAVE: SubmitStep = { name: "merchant-save", method: "PUT", path: merchantPath() };

const BAKERY = "Synthetic Fern Bakery", OTHER = "Synthetic Cobalt Stores", ALIAS_NAME = "FERN BKY LUSAKA";
/** A one-pixel PNG; the server stores its own 512 px copy. */
const LOGO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const STORED_LOGO_PX = 512, TOUCH_PX = 44, PHONE_WIDTH = 320;

async function expectTouchable(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const area = await control.boundingBox();
  if (!area) throw new Error("a control of the merchant form is not on the screen");
  expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(TOUCH_PX);
  expect(area.x).toBeGreaterThanOrEqual(0);
  expect(area.x + area.width).toBeLessThanOrEqual(PHONE_WIDTH);
}

testWithMutants("a merchant gets an alias and a logo that later saves keep, and loses them only when asked", {
  corrupt: [ALIAS],
}, async (page) => {
  const fixture = await createCompletionFixture();
  const merchantId = randomUUID();
  await withFixtureClient((client) => client.query(
    "INSERT INTO merchants (id, household_id, name) VALUES ($1, $3, $4), ($2, $3, $5)",
    [merchantId, randomUUID(), fixture.householdId, BAKERY, OTHER]));
  const servedAliases = async () => {
    const response = await page.request.get(`/api/merchants/${merchantId}`, {
      headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
    });
    expect(response.status()).toBe(200);
    const { data } = await response.json() as { data: { aliases: { aliasName: string }[] } };
    return data.aliases.map((alias) => alias.aliasName).join(",") || "none";
  };
  const storedAliases = () => storedValue(
    "SELECT coalesce(string_agg(alias_name, ','), 'none') AS value FROM merchant_aliases WHERE merchant_id = $1", [merchantId]);
  const storedLogo = () => storedValue("SELECT coalesce(logo_url, 'none') AS value FROM merchants WHERE id = $1", [merchantId]);

  await signInAs(page, fixture);
  await page.goto("/settings/merchants");
  const row = page.getByRole("listitem", { name: new RegExp(`^${BAKERY} - `) });
  const logo = row.getByRole("img", { name: BAKERY, exact: true });
  const form = page.getByRole("dialog", { name: "Edit Merchant", exact: true });
  const openForm = async () => {
    await row.hover();
    await page.getByRole("button", { name: `Edit ${BAKERY}`, exact: true }).click();
    await expect(form).toBeVisible();
  };
  const save = async () => {
    expect((await submitStep(page, SAVE, () => form.getByRole("button", { name: "Save", exact: true }).click())).status()).toBe(200);
    await expect(form).toBeHidden();
  };
  await expect(row).toBeVisible();
  await expect(logo).toHaveCount(0);

  // Another merchant's name is refused, and what was typed stays to be corrected.
  await openForm();
  const alias = form.getByRole("textbox", { name: "New alias", exact: true });
  const addAlias = form.getByRole("button", { name: "Add", exact: true });
  await alias.fill(OTHER);
  const refused = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/aliases"));
  await addAlias.click();
  expect((await refused).status()).toBe(409);
  await expect(page.getByText("Failed to add alias", { exact: true })).toBeVisible();
  await expect(alias).toHaveValue(OTHER);

  await alias.fill(ALIAS_NAME);
  expect((await submitStep(page, ALIAS, () => addAlias.click())).status()).toBe(201);
  await readBack(ALIAS, ALIAS_NAME, {
    api: async () => responseValue(await servedAliases(), "aliases"),
    database: storedAliases,
  });
  await expect(alias).toHaveValue("");
  await expect(form.getByText(ALIAS_NAME, { exact: true })).toBeVisible();

  // The logo is saved by its own button; saving the rest of the form must not undo it.
  await form.getByLabel("Upload Logo", { exact: true }).setInputFiles({ name: "fern.png", mimeType: "image/png", buffer: LOGO });
  expect((await submitStep(page, UPLOAD, () => form.getByRole("button", { name: "Upload", exact: true }).click())).status()).toBe(200);
  const uploaded = await storedLogo();
  expect(uploaded).toMatch(new RegExp(`^/uploads/merchant-logos/${fixture.householdId}/${UUID}\\.png$`));
  await expect(form.getByLabel("Logo URL (optional)", { exact: true })).toHaveValue(uploaded);
  await form.getByRole("textbox", { name: "Notes", exact: true }).fill("Bread on Fridays");

  await page.setViewportSize({ width: PHONE_WIDTH, height: 812 });
  for (const control of [alias, addAlias, form.getByRole("button", { name: `Remove alias ${ALIAS_NAME}`, exact: true }),
    form.getByLabel("Upload Logo", { exact: true }), form.getByRole("button", { name: "Upload", exact: true }),
    form.getByRole("button", { name: "Remove Logo", exact: true }), form.getByRole("button", { name: "Save", exact: true })]) {
    await expectTouchable(control);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await save();
  expect(await storedLogo()).toBe(uploaded);
  expect(await storedValue("SELECT notes AS value FROM merchants WHERE id = $1", [merchantId])).toBe("Bread on Fridays");
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(STORED_LOGO_PX);

  // Removing it is not undone by a save either.
  await openForm();
  expect((await submitStep(page, REMOVE_LOGO, () => form.getByRole("button", { name: "Remove Logo", exact: true }).click())).status()).toBe(200);
  await expect(form.getByLabel("Logo URL (optional)", { exact: true })).toHaveValue("");
  await save();
  expect(await storedLogo()).toBe("none");
  await expect(logo).toHaveCount(0);

  // The merchant's own page lists the alias and can take it away.
  await row.hover();
  await page.getByRole("button", { name: `View ${BAKERY} details`, exact: true }).click();
  const details = page.getByRole("dialog", { name: BAKERY, exact: true });
  await expect(details.getByText(ALIAS_NAME, { exact: true })).toBeVisible();
  expect((await submitStep(page, UNALIAS,
    () => details.getByRole("button", { name: `Remove alias ${ALIAS_NAME}`, exact: true }).click())).status()).toBe(200);
  await expect(details.getByText("No aliases yet.", { exact: true })).toBeVisible();
  expect(await storedAliases()).toBe("none");

  expect(await storedValue(`SELECT string_agg(entity_type || ':' || action, ',' ORDER BY created_at, id) AS value
    FROM audit_logs WHERE household_id = $1 AND entity_type IN ('merchant', 'merchant_alias')`, [fixture.householdId]))
    .toBe("merchant_alias:CREATE,merchant:UPDATE,merchant:UPDATE,merchant:UPDATE,merchant:UPDATE,merchant_alias:DELETE");
});
