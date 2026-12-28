import type { APIResponse, Request, Response, Route } from "@playwright/test";
import { expect, type Page } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const PROFILE_PAGE = "/settings/profile";
const PROFILE_API = "/api/settings/profile";
const ORIGINAL_BIO = "I track a synthetic household budget.";
const SAVED_BIO = "I review the synthetic household budget every month.";
const SAVE_PROFILE: SubmitStep = {
  name: "profile-bio", method: "PUT", path: PROFILE_API, corruptField: "bio",
  corruptWith: value => typeof value === "string" ? "I review the synthetic household budget every quarter." : undefined,
};

const untouched = {
  firstName: "Profile",
  lastName: "Fixture",
  fullName: "Synthetic Profile Fixture",
  displayName: "Synthetic Profile",
  birthday: "1990-05-15",
  birthdayHideYear: true,
  gender: "female",
  timezone: "Africa/Lusaka",
  address: {
    addressLine1: "Synthetic Avenue", addressLine2: "", city: "Lusaka", state: "Lusaka", postalCode: "", country: "ZM",
  },
  socialLinks: { linkedin: "", facebook: "", twitter: "", github: "", email: "profile-contact@example.invalid", website: "" },
  annualIncome: "24680.50",
  incomeFrequency: "annual",
  employmentStatus: "self-employed",
  investmentGoal: "home_purchase",
  riskTolerance: "medium",
};
type Profile = typeof untouched & { id: string; email: string; emailVerified: boolean; bio: string };

async function seedProfile(userId: string): Promise<void> {
  const result = await withFixtureClient(client => client.query(
    `UPDATE users SET first_name = $2, last_name = $3, full_name = $4, display_name = $5,
       birthday = $6, birthday_hide_year = $7, gender = $8, timezone = $9, address = $10::jsonb, social_links = $11::jsonb,
       annual_income = $12, income_frequency = $13, employment_status = $14, investment_goal = $15, risk_tolerance = $16, bio = $17
     WHERE id = $1`,
    [userId, untouched.firstName, untouched.lastName, untouched.fullName, untouched.displayName,
      untouched.birthday, untouched.birthdayHideYear, untouched.gender, untouched.timezone,
      JSON.stringify(untouched.address), JSON.stringify(untouched.socialLinks), untouched.annualIncome,
      untouched.incomeFrequency, untouched.employmentStatus, untouched.investmentGoal, untouched.riskTolerance, ORIGINAL_BIO],
  ));
  expect(result.rowCount).toBe(1);
}

async function storedProfile(userId: string): Promise<Profile> {
  const { rows } = await withFixtureClient(client => client.query<Profile>(
    `SELECT id, email, email_verified AS "emailVerified", first_name AS "firstName", last_name AS "lastName",
       full_name AS "fullName", display_name AS "displayName", birthday::text AS birthday, birthday_hide_year AS "birthdayHideYear",
       gender, timezone, address, social_links AS "socialLinks", annual_income::text AS "annualIncome",
       income_frequency AS "incomeFrequency", employment_status AS "employmentStatus", investment_goal AS "investmentGoal",
       risk_tolerance AS "riskTolerance", bio
     FROM users WHERE id = $1`, [userId],
  ));
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function profileFrom(response: APIResponse | Response): Promise<Profile> {
  expect(response.status()).toBe(200);
  const body = await response.json() as { success: boolean; data: { profile: Profile } };
  expect(body.success).toBe(true);
  return body.data.profile;
}

function waitForProfileGet(page: Page, url: string) {
  return page.waitForResponse(response => isMountedProfileGet(page, response.request(), url));
}

function isMountedProfileGet(page: Page, request: Request, url: string) {
  return request.url() === url && request.method() === "GET" && request.frame() === page.mainFrame() &&
    new URL(page.url()).pathname === PROFILE_PAGE;
}

function expectActor(response: Response, subject: string, household: string) {
  const headers = response.request().headers();
  expect(headers["x-capital-subject"]).toBe(subject);
  expect(headers["x-capital-household"]).toBe(household);
}

testWithMutants("a signed-in user saves a Profile bio and reads it back after reload", { corrupt: [SAVE_PROFILE] }, async page => {
  const fixture = await createCompletionFixture();
  await seedProfile(fixture.userId);
  const identity = { ...untouched, id: fixture.userId, email: fixture.email, emailVerified: true };
  expect(await storedProfile(fixture.userId)).toEqual({ ...identity, bio: ORIGINAL_BIO });
  await signInAs(page, fixture);

  const profileUrl = new URL(PROFILE_API, page.url()).href;
  const signedHeaders = { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId };
  const bio = page.getByRole("textbox", { name: "About Me", exact: true });
  const save = page.getByRole("button", { name: "Save", exact: true });
  let profileWrites = 0;
  page.on("request", request => {
    if (request.url() === profileUrl && request.method() === "PUT") profileWrites++;
  });

  // Exercise the failed initial read locally. Retry and all persisted read-backs use the server.
  const context = page.context();
  const refuseRead = async (route: Route) => {
    if (!isMountedProfileGet(page, route.request(), profileUrl)) return route.fallback();
    await route.fulfill({ status: 503, json: { success: false, error: { code: "FIXTURE_PROFILE_UNAVAILABLE" } } });
  };
  await context.route(profileUrl, refuseRead);
  try {
    await page.goto(PROFILE_PAGE);
    await expect(page.getByText("Your profile could not be loaded.", { exact: true })).toBeVisible();
    await expect(bio).toHaveCount(0);
    await expect(save).toHaveCount(0);
    expect(profileWrites).toBe(0);
  } finally {
    await context.unroute(profileUrl, refuseRead);
  }
  const initialRead = waitForProfileGet(page, profileUrl);
  await page.getByRole("button", { name: "Retry loading profile", exact: true }).click();
  const initial = await initialRead;
  expectActor(initial, fixture.userId, fixture.householdId);
  expect(await profileFrom(initial)).toMatchObject({ ...identity, bio: ORIGINAL_BIO });
  await expect(bio).toHaveValue(ORIGINAL_BIO);
  await expect(save).toBeEnabled();
  await bio.fill(SAVED_BIO);

  const written = await submitStep(page, SAVE_PROFILE, () => save.click());
  expect(written.status()).toBe(200);
  expectActor(written, fixture.userId, fixture.householdId);
  expect(Boolean(written.request().headers()["x-csrf-token"])).toBe(true);
  // Read the committed value before checking anything that expects the original bio in the UI or acknowledgement.
  const apiProfile = await profileFrom(await page.request.get(profileUrl, { headers: signedHeaders }));
  const dbProfile = await storedProfile(fixture.userId);
  await readBack(SAVE_PROFILE, SAVED_BIO, {
    api: async () => apiProfile.bio,
    db: async () => dbProfile.bio,
  });
  expect(apiProfile).toMatchObject({ ...identity, bio: SAVED_BIO });
  expect(dbProfile).toEqual({ ...identity, bio: SAVED_BIO });
  const { rows: audits } = await withFixtureClient(client => client.query(
    `SELECT user_id, household_id, details FROM audit_logs
     WHERE entity_id = $1 AND entity_type = 'user' AND action = 'UPDATE'`, [fixture.userId],
  ));
  expect(audits).toEqual([{ user_id: fixture.userId, household_id: null, details: { changedFields: ["bio"], changes: null } }]);
  expect(profileWrites).toBe(1);
  await expect(bio).toHaveValue(SAVED_BIO);
  await expect(save).toBeEnabled();

  const reloadRead = waitForProfileGet(page, profileUrl);
  await page.reload();
  await expect(page).toHaveURL(PROFILE_PAGE);
  const reloaded = await reloadRead;
  expectActor(reloaded, fixture.userId, fixture.householdId);
  expect(await profileFrom(reloaded)).toMatchObject({ ...identity, bio: SAVED_BIO });
  await expect(bio).toHaveValue(SAVED_BIO);
  await expect(page.getByRole("textbox", { name: "First Name", exact: true })).toHaveValue(untouched.firstName);
  await expect(page.getByRole("textbox", { name: "Last Name", exact: true })).toHaveValue(untouched.lastName);
  await page.getByRole("tab", { name: "Financial", exact: true }).click();
  const financial = page.getByRole("tabpanel", { name: "Financial", exact: true });
  await expect(financial.getByPlaceholder("0.00", { exact: true })).toHaveValue(untouched.annualIncome);
  await expect(financial.locator("#employmentStatus")).toHaveText("Self-employed");
  expect(profileWrites).toBe(1);
});
