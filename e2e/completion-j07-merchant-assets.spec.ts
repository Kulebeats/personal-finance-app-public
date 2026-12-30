import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitForData, submitStep, type SubmitStep } from "./utils/submit";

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

const MERCHANTS_PATH = "/api/merchants";
const CREATE: SubmitStep = { name: "merchant-create-notes", method: "POST", path: MERCHANTS_PATH, corruptField: "notes" };

interface MerchantSnapshot {
  id: string;
  name: string;
  notes: string | null;
  logoUrl: string | null;
}

testWithMutants("Add Merchant retries a failed logo upload on the saved merchant", { corrupt: [CREATE] }, async (page) => {
  const fixture = await createCompletionFixture();
  const name = "Synthetic Juniper Grocer";
  const originalNotes = "Produce arrives Monday";
  const revisedNotes = "Produce arrives Thursday";
  const filename = "juniper.png";
  await signInAs(page, fixture);
  await page.goto("/settings/merchants");
  const merchantsUrl = page.url();
  const appOrigin = new URL(merchantsUrl).origin;

  const writes: string[] = [];
  const merchantWrite = (method: string, url: string) => {
    const { origin, pathname } = new URL(url);
    if (origin === appOrigin && ["POST", "PUT", "PATCH", "DELETE"].includes(method) &&
        (pathname === MERCHANTS_PATH || pathname.startsWith(`${MERCHANTS_PATH}/`))) {
      return `${method} ${pathname}`;
    }
  };
  page.on("request", (request) => {
    const write = merchantWrite(request.method(), request.url());
    if (write) writes.push(write);
  });
  page.on("response", (response) => {
    const write = merchantWrite(response.request().method(), response.url());
    if (write) writes.push(`${write} returned ${response.status()}`);
  });

  const isLogoUrl = (url: URL) => url.origin === appOrigin && merchantPath("/logo").test(url.pathname);
  let rejectedLogo = false;
  await page.context().route(isLogoUrl, async (route) => {
    if (route.request().method() !== "POST" || rejectedLogo) return route.fallback();
    rejectedLogo = true;
    await route.fulfill({
      status: 422,
      json: { success: false, error: { code: "VALIDATION_ERROR", message: "Synthetic logo rejection" } },
    });
  });

  const form = page.getByRole("dialog", { name: /^(Add|Edit) Merchant$/ });
  const merchantName = form.getByRole("textbox", { name: "Name", exact: true });
  const notes = form.getByRole("textbox", { name: "Notes", exact: true });
  const file = form.getByLabel("Upload Logo", { exact: true });
  const save = form.getByRole("button", { name: "Save", exact: true });
  await page.getByRole("button", { name: "Add Merchant", exact: true }).click();
  await expect(form).toHaveAccessibleName("Add Merchant");
  await merchantName.fill(name);
  await notes.fill(originalNotes);
  await file.setInputFiles({ name: filename, mimeType: "image/png", buffer: LOGO });

  const [refused, created] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === "POST" && isLogoUrl(new URL(response.url()))),
    submitForData<{ merchant: MerchantSnapshot }>(page, CREATE, () => save.click()),
  ]);
  const merchantId = created.merchant.id;
  expect(merchantId).toMatch(new RegExp(`^${UUID}$`));
  const detailPath = `${MERCHANTS_PATH}/${merchantId}`;
  const logoPath = `${detailPath}/logo`;
  expect(refused.status()).toBe(422);
  const firstWrites = [
    `POST ${MERCHANTS_PATH}`, `POST ${MERCHANTS_PATH} returned 201`,
    `POST ${logoPath}`, `POST ${logoPath} returned 422`,
  ];
  await expect(form.getByRole("status")).toHaveText("Merchant details were saved. The logo upload failed. Select Save to retry.");
  expect(writes).toEqual(firstWrites);

  const servedMerchant = async () => {
    const response = await page.request.get(detailPath, {
      headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
    });
    expect(response.status()).toBe(200);
    const { data } = await response.json() as { data: { merchant: MerchantSnapshot } };
    return data.merchant;
  };
  const storedMerchants = async () => (await withFixtureClient((client) => client.query<MerchantSnapshot>(
    'SELECT id, name, notes, logo_url AS "logoUrl" FROM merchants WHERE household_id = $1', [fixture.householdId],
  ))).rows;

  // Read the committed create before the retry can overwrite the original notes.
  const [partialApi, partialRows] = await Promise.all([servedMerchant(), storedMerchants()]);
  expect(partialRows).toHaveLength(1);
  await readBack(CREATE, originalNotes, {
    api: async () => responseValue(partialApi.notes, "notes"),
    database: async () => responseValue(partialRows[0].notes, "notes"),
  });
  const partial = { id: merchantId, name, notes: originalNotes, logoUrl: null };
  expect(partialApi).toMatchObject(partial);
  expect(partialRows).toEqual([partial]);

  await expect(merchantName).toHaveValue(name);
  await expect(notes).toHaveValue(originalNotes);
  expect(await file.evaluate((input: HTMLInputElement) => input.files?.[0]?.name)).toBe(filename);
  await notes.fill(revisedNotes);
  const [uploaded, updated] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === "POST" && response.url() === `${appOrigin}${logoPath}`),
    submitForData<{ merchant: MerchantSnapshot }>(page, { ...SAVE, path: detailPath }, () => save.click(), 200),
  ]);
  expect(updated.merchant).toMatchObject({ ...partial, notes: revisedNotes });
  expect(uploaded.status()).toBe(200);
  const { data: upload } = await uploaded.json() as { data: { merchant: MerchantSnapshot; logoUrl: string } };
  expect(upload.logoUrl).toMatch(new RegExp(`^/uploads/merchant-logos/${fixture.householdId}/${UUID}\\.png$`));
  const saved = { ...partial, notes: revisedNotes, logoUrl: upload.logoUrl };
  expect(upload.merchant).toMatchObject(saved);
  await expect(form).toBeHidden();

  await page.goto("about:blank");
  const logoReadback = page.waitForRequest(
    (request) => request.method() === "GET" && request.url() === `${appOrigin}${upload.logoUrl}` &&
      request.frame() === page.mainFrame() && page.url() === merchantsUrl,
  );
  await page.goto(merchantsUrl);
  const row = page.getByRole("listitem", { name: new RegExp(`^${name} - `) });
  const logo = row.getByRole("img", { name, exact: true });
  await row.scrollIntoViewIfNeeded();
  const servedLogo = await (await logoReadback).response();
  if (!servedLogo) throw new Error("The saved logo request received no response");
  expect(servedLogo.status()).toBe(200);

  // ProtectedImage renders an object URL from the authorized upload response.
  await expect(logo).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(STORED_LOGO_PX);
  const displayedBytes = await logo.evaluate(async (image: HTMLImageElement) => {
    const response = await fetch(image.src);
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  });
  // Chromium may drop the page's own response body by now, so the stored file is read again.
  const storedLogo = await page.request.get(upload.logoUrl, {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(storedLogo.status()).toBe(200);
  const storedBytes = await storedLogo.body();
  expect(storedBytes.length).toBeGreaterThan(0);
  expect(Buffer.from(displayedBytes).equals(storedBytes), "the page shows the stored logo").toBe(true);
  await row.hover();
  await row.getByRole("button", { name: `Edit ${name}`, exact: true }).click();
  await expect(notes).toHaveValue(revisedNotes);
  await expect(form.getByLabel("Logo URL (optional)", { exact: true })).toHaveValue(upload.logoUrl);
  expect(await servedMerchant()).toMatchObject(saved);
  expect(await storedMerchants()).toEqual([saved]);
  const { rows: uploads } = await withFixtureClient((client) => client.query(
    `SELECT original_filename AS name, replace(file_path, chr(92), '/') AS path
     FROM merchant_logo_uploads WHERE merchant_id = $1`, [merchantId],
  ));
  expect(uploads).toEqual([{ name: filename, path: upload.logoUrl.slice(1) }]);
  expect(writes).toEqual([
    ...firstWrites, `PUT ${detailPath}`, `PUT ${detailPath} returned 200`,
    `POST ${logoPath}`, `POST ${logoPath} returned 200`,
  ]);
});
