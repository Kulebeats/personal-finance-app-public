import type { BrowserContext, Response } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { ledgerRequest } from "./utils/write-ledger";

const securityPath = "/settings/security";
const sessionsPath = "/api/settings/security/sessions";
const historyPath = "/api/settings/security/login-history";
const stepUpPath = "/api/settings/security/step-up";
const revokeAction = /^Revoke session for /;
type SessionIdentity = { id: string; isCurrent: boolean };
type SessionRow = SessionIdentity & { browser: string | null; os: string | null };
type LoginHistoryRow = { id: string; success: boolean };

async function signIn(page: Page, fixture: CompletionFixture) {
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/");
  const me = await page.request.get("/api/auth/me");
  expect(me.status()).toBe(200);
}

async function persistedSessions(userId: string) {
  return withFixtureClient(async client => {
    const { rows: tracking } = await client.query<{ id: string }>(
      "SELECT id FROM user_sessions WHERE user_id = $1 ORDER BY id", [userId]);
    const { rows: [counts] } = await client.query<{ stored: number; revoked: number; generation: number }>(`SELECT
      (SELECT count(*)::int FROM session WHERE sess->>'userId' = $1::text) AS stored,
      (SELECT count(*)::int FROM session_revocations WHERE user_id = $1::uuid) AS revoked,
      security_generation AS generation FROM users WHERE id = $1::uuid`, [userId]);
    return { tracking: tracking.map(row => row.id), ...counts };
  });
}

async function persistedLoginHistory(userId: string) {
  return withFixtureClient(async client => (await client.query<LoginHistoryRow>(
    "SELECT id, success FROM user_login_history WHERE user_id = $1", [userId],
  )).rows);
}

function expectSigned(response: Response, fixture: CompletionFixture) {
  const headers = response.request().headers();
  expect(headers["x-capital-subject"]).toBe(fixture.userId);
  expect(headers["x-capital-household"]).toBe(fixture.householdId);
}

const securityCard = (page: Page, name: string) => page.locator("div.rounded-xl.bg-card").filter({
  has: page.getByRole("heading", { name, exact: true, level: 2 }),
});

async function closeContexts(...contexts: BrowserContext[]) {
  // Close pages with guards installed, then drain their in-flight handlers
  // before disposing the request contexts that own fetched response bodies.
  for (const context of contexts) {
    for (const page of context.pages()) await page.close();
    await context.unrouteAll({ behavior: "wait" });
    await context.close();
  }
}

async function expectSecurityCards(
  page: Page, securityUrl: string, fixture: CompletionFixture, navigate: () => Promise<unknown>,
  expectedSessions: SessionIdentity[], expectedHistory: LoginHistoryRow[],
) {
  const waitForGet = (path: string) => {
    const url = new URL(path, securityUrl).href;
    return page.waitForResponse(response => response.url() === url && response.request().method() === "GET");
  };
  const [sessionsResponse, historyResponse] = await Promise.all([
    waitForGet(sessionsPath), waitForGet(historyPath), navigate(),
  ]);
  await expect(page).toHaveURL(securityUrl);
  for (const response of [sessionsResponse, historyResponse]) {
    expect(response.status()).toBe(200);
    expectSigned(response, fixture);
  }

  const sessionsBody: { success: boolean; data: { sessions: SessionRow[] } } = await sessionsResponse.json();
  expect(sessionsBody.success).toBe(true);
  const { sessions } = sessionsBody.data;
  expect(sessions).toHaveLength(expectedSessions.length);
  expect(sessions.map(({ id, isCurrent }) => ({ id, isCurrent }))).toEqual(expect.arrayContaining(expectedSessions));
  const historyBody: { success: boolean; data: { history: LoginHistoryRow[] } } = await historyResponse.json();
  expect(historyBody.success).toBe(true);
  const { history } = historyBody.data;
  expect(history).toHaveLength(expectedHistory.length);
  expect(history.map(({ id, success }) => ({ id, success }))).toEqual(expect.arrayContaining(expectedHistory));

  const sessionsCard = securityCard(page, "Active Sessions");
  const rows = sessionsCard.locator("div.rounded-lg");
  await expect(rows).toHaveCount(sessions.length);
  await expect(sessionsCard.getByText("Current", { exact: true })).toHaveCount(1);
  await expect(sessionsCard.getByRole("button", { name: revokeAction })).toHaveCount(sessions.length - 1);
  // The card renders rows in response order, including devices with identical display names.
  for (const [index, session] of sessions.entries()) {
    const row = rows.nth(index);
    const device = `${session.browser || "Unknown Browser"} on ${session.os || "Unknown OS"}`;
    await expect(row.getByText(device, { exact: true })).toBeVisible();
    if (session.isCurrent) {
      await expect(row.getByText("Current", { exact: true })).toBeVisible();
      await expect(row.getByRole("button", { name: revokeAction })).toHaveCount(0);
    } else {
      await expect(row.getByRole("button", { name: `Revoke session for ${device}`, exact: true })).toBeVisible();
    }
  }
  const revokeAll = sessionsCard.getByRole("button", { name: "Revoke All Others", exact: true });
  if (sessions.length > 1) await expect(revokeAll).toBeVisible();
  else await expect(revokeAll).toHaveCount(0);

  const loginHistoryCard = securityCard(page, "Login History");
  await expect(loginHistoryCard.getByText("Successful login", { exact: true }).filter({ visible: true })).toHaveCount(2);
  await expect(loginHistoryCard.getByText("Failed login attempt", { exact: true })).toHaveCount(0);
}

test("two browser jars revoke only the selected authenticated device", async ({ browser, baseURL }) => {
  expect(baseURL).toBeTruthy();
  const fixture = await createCompletionFixture();
  const first = await browser.newContext({ baseURL, timezoneId: "Africa/Lusaka" });
  const second = await browser.newContext({ baseURL, timezoneId: "Africa/Lusaka" });
  try {
    const firstPage = await first.newPage();
    const secondPage = await second.newPage();
    await signIn(firstPage, fixture);
    const initialResponse = await first.request.get("/api/settings/security/sessions");
    expect(initialResponse.status()).toBe(200);
    const initial = (await initialResponse.json()).data.sessions as { id: string }[];
    expect(initial).toHaveLength(1);
    const preservedId = initial[0].id;
    await signIn(secondPage, fixture);
    const bothResponse = await first.request.get("/api/settings/security/sessions");
    expect(bothResponse.status()).toBe(200);
    const both = (await bothResponse.json()).data.sessions as { id: string }[];
    expect(both).toHaveLength(2);
    const selected = both.filter(row => row.id !== preservedId);
    expect(selected).toHaveLength(1);
    expect(await persistedSessions(fixture.userId)).toEqual({
      tracking: [preservedId, selected[0].id].sort(), stored: 2, revoked: 0, generation: 0,
    });
    const loginHistory = await persistedLoginHistory(fixture.userId);
    expect(loginHistory.map(entry => entry.success)).toEqual([true, true]);
    const securityPage = await first.newPage();
    const securityUrl = new URL(securityPath, baseURL).href;
    const preservedSession = { id: preservedId, isCurrent: true };
    await expectSecurityCards(securityPage, securityUrl, fixture,
      () => securityPage.goto(securityPath, { waitUntil: "domcontentloaded" }),
      [preservedSession, { id: selected[0].id, isCurrent: false }], loginHistory);

    const firstWrites = ledgerRequest(first.request);
    const stepUp = await firstWrites.post("/api/settings/security/step-up", { data: { password: fixture.password } });
    expect(stepUp.status()).toBe(200);
    const revoked = await firstWrites.delete(`/api/settings/security/sessions/${selected[0].id}`);
    expect(revoked.status()).toBe(200);
    expect((await revoked.json()).success).toBe(true);
    expect((await first.request.get("/api/auth/me")).status()).toBe(200);
    expect((await second.request.get("/api/auth/me")).status()).toBe(401);
    expect(await persistedSessions(fixture.userId)).toEqual({ tracking: [preservedId], stored: 1, revoked: 1, generation: 0 });
    await secondPage.reload();
    await expect(secondPage).toHaveURL(/\/login(?:\?|$)/);
    await expect(secondPage.getByRole("button", { name: /sign in/i })).toBeVisible();
    await firstPage.reload();
    await expect(firstPage).toHaveURL("/");
    await expect(firstPage.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
    expect((await first.request.get("/api/auth/me")).status()).toBe(200);
    await expectSecurityCards(securityPage, securityUrl, fixture,
      () => securityPage.reload({ waitUntil: "domcontentloaded" }), [preservedSession], loginHistory);
  } finally {
    await closeContexts(second, first);
  }
});

test("revokes another device from Active Sessions after password step-up", async ({ browser, baseURL }) => {
  expect(baseURL).toBeTruthy();
  const fixture = await createCompletionFixture();
  const first = await browser.newContext({ baseURL, timezoneId: "Africa/Lusaka" });
  const second = await browser.newContext({ baseURL, timezoneId: "Africa/Lusaka" });
  try {
    const securityPage = await first.newPage();
    const secondPage = await second.newPage();
    await signIn(securityPage, fixture);
    const firstList = await first.request.get(sessionsPath);
    expect(firstList.status()).toBe(200);
    const initial: SessionRow[] = (await firstList.json()).data.sessions;
    expect(initial).toMatchObject([{ isCurrent: true }]);
    const preservedId = initial[0].id;

    await signIn(secondPage, fixture);
    const secondList = await second.request.get(sessionsPath);
    expect(secondList.status()).toBe(200);
    const secondSessions: SessionRow[] = (await secondList.json()).data.sessions;
    expect(secondSessions).toHaveLength(2);
    const other = secondSessions.filter(row => row.isCurrent === true);
    expect(other).toHaveLength(1);
    const selectedId = other[0].id;
    expect(selectedId).not.toBe(preservedId);
    expect(secondSessions.find(row => row.id === preservedId)?.isCurrent).toBe(false);

    const preserved = { id: preservedId, isCurrent: true };
    const before = { tracking: [preservedId, selectedId].sort(), stored: 2, revoked: 0, generation: 0 };
    expect(await persistedSessions(fixture.userId)).toEqual(before);
    const history = await persistedLoginHistory(fixture.userId);
    expect(history.map(entry => entry.success)).toEqual([true, true]);
    const securityUrl = new URL(securityPath, baseURL).href;
    await expectSecurityCards(securityPage, securityUrl, fixture,
      () => securityPage.goto(securityPath, { waitUntil: "domcontentloaded" }),
      [preserved, { id: selectedId, isCurrent: false }], history);

    const matches = (response: Response, method: string, path: string) =>
      response.request().method() === method && response.url() === new URL(path, securityUrl).href;
    const revokePath = `${sessionsPath}/${selectedId}`;
    const sessionsCard = securityCard(securityPage, "Active Sessions");
    const [refused] = await Promise.all([
      securityPage.waitForResponse(response => matches(response, "DELETE", revokePath)),
      sessionsCard.getByRole("button", { name: revokeAction }).click(),
    ]);
    expectSigned(refused, fixture);
    expect(refused.request().postData() === null).toBe(true);
    expect(refused.status()).toBe(401);
    expect(await refused.json()).toMatchObject({
      success: false, requiresStepUp: true, level: "SETTINGS", error: { code: "STEP_UP_REQUIRED" },
    });

    const dialog = securityPage.getByRole("dialog", { name: "Confirm it's you", exact: true });
    await expect(dialog).toBeVisible();
    expect(await persistedSessions(fixture.userId)).toEqual(before);
    expect((await second.request.get(sessionsPath)).status()).toBe(200);

    await dialog.getByLabel("Password", { exact: true }).fill(fixture.password);
    // The mounted card can refetch as soon as the replay commits.
    const mountedRead = securityPage.waitForResponse(async response => {
      if (!matches(response, "GET", sessionsPath) || response.status() !== 200) return false;
      const body = await response.json().catch(() => null);
      const rows = body?.data?.sessions;
      return body?.success === true && Array.isArray(rows) && rows.length === 1 &&
        rows[0].id === preservedId && rows[0].isCurrent === true;
    });
    void mountedRead.catch(() => undefined);
    const [verified, replayed] = await Promise.all([
      securityPage.waitForResponse(response => matches(response, "POST", stepUpPath)),
      securityPage.waitForResponse(response => matches(response, "DELETE", revokePath)),
      dialog.getByRole("button", { name: "Confirm", exact: true }).click(),
    ]);
    expectSigned(verified, fixture);
    expect(verified.status()).toBe(200);
    expect(Object.keys(verified.request().postDataJSON() ?? {})).toEqual(["password"]);
    expect((await verified.json()).success).toBe(true);
    expectSigned(replayed, fixture);
    expect(replayed.request().postData() === null).toBe(true);
    expect(replayed.status()).toBe(200);
    expect((await replayed.json()).success).toBe(true);
    expectSigned(await mountedRead, fixture);

    await expect(dialog).toBeHidden();
    await expect(securityPage).toHaveURL(securityUrl);
    await expect(sessionsCard.locator("div.rounded-lg")).toHaveCount(1);
    await expect(sessionsCard.getByText("Current", { exact: true })).toBeVisible();
    await expect(sessionsCard.getByRole("button", { name: revokeAction })).toHaveCount(0);
    await expect(sessionsCard.getByRole("button", { name: "Revoke All Others", exact: true })).toHaveCount(0);
    expect(await persistedSessions(fixture.userId)).toEqual({ tracking: [preservedId], stored: 1, revoked: 1, generation: 0 });

    const denied = await second.request.get(sessionsPath);
    expect(denied.status()).toBe(401);
    expect((await denied.json()).error.code).toBe("UNAUTHORIZED");
    const retained = await first.request.get("/api/auth/me");
    expect(retained.status()).toBe(200);
    expect((await retained.json()).data.user.id).toBe(fixture.userId);
    await secondPage.reload();
    await expect(secondPage).toHaveURL(/\/login(?:\?|$)/);
    await expect(secondPage.getByRole("button", { name: /sign in/i })).toBeVisible();
  } finally {
    await closeContexts(second, first);
  }
});
