import { randomUUID } from "node:crypto";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { shownText, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const ACCOUNT_PATH = /^\/api\/accounts\/[0-9a-f-]+$/;
const EDIT_ACCOUNT: SubmitStep = { name: "account-edit", method: "PUT", path: ACCOUNT_PATH, corruptField: "name" };
const HIDE_ACTIVITY: SubmitStep = { name: "account-visibility", method: "PATCH", path: /^\/api\/accounts\/[0-9a-f-]+\/settings$/ };
const DELETE_ACCOUNT: SubmitStep = { name: "account-delete", method: "DELETE", path: ACCOUNT_PATH };

testWithMutants("an account is edited, refused when it changed elsewhere, and deleted from its own page",
  { corrupt: [EDIT_ACCOUNT] }, async (page) => {
    const fixture = await createCompletionFixture();
    const { householdId, userId } = fixture;
    const accountId = randomUUID();
    const original = "Travel float";
    const renamed = "Travel savings";
    await withFixtureClient((client) => client.query(`INSERT INTO accounts
      (id, household_id, name, type, currency, initial_balance, balance, institution, is_private, updated_at)
      VALUES ($1, $2, $3, 'checking', 'ZMW', 250, 250, 'Old Bank', false, '2026-12-01 10:00:00.123456')`, [accountId, householdId, original]));
    const stored = (column: "name" | "institution" | "balance" | "exclude_from_net_worth") => storedValue(
      `SELECT ${column}::text AS value FROM accounts WHERE id = $1 AND household_id = $2`, [accountId, householdId]);
    const audited = (action: "UPDATE" | "DELETE") => storedValue(`SELECT count(*)::text AS value FROM audit_logs
      WHERE household_id = $1 AND user_id = $2 AND entity_type = 'account' AND entity_id = $3 AND action = $4`,
      [householdId, userId, accountId, action]);

    await signInAs(page, fixture);
    await page.goto("/accounts");
    await page.goto(`/accounts/${accountId}`);
    const editor = page.getByRole("dialog", { name: "Edit Account" });
    const openEditor = async () => {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByRole("menuitem", { name: "Edit account" }).click();
      await expect(editor).toBeVisible();
    };

    // Cancel drops the edit and the unconfirmed delete.
    await openEditor();
    await editor.getByLabel("Account Name").fill("Abandoned name");
    await editor.getByRole("button", { name: "Delete account" }).click();
    await expect(editor.getByRole("button", { name: "Confirm Delete" })).toBeVisible();
    await editor.getByRole("button", { name: "Cancel" }).last().click();
    await expect(editor).toBeHidden();
    await openEditor();
    await expect(editor.getByLabel("Account Name")).toHaveValue(original);
    await expect(editor.getByRole("button", { name: "Confirm Delete" })).toHaveCount(0);

    // One save carries the new name, a cleared institution and a visibility choice.
    await editor.getByLabel("Account Name").fill(renamed);
    await editor.getByLabel("Institution").fill("");
    await editor.getByRole("switch", { name: "Exclude from net worth" }).click();
    const settingsSaved = page.waitForResponse((response) => response.request().method() === HIDE_ACTIVITY.method
      && new URL(response.url()).pathname === `/api/accounts/${accountId}/settings`);
    const saved = await submitStep(page, EDIT_ACCOUNT, () => editor.getByRole("button", { name: "Save Changes" }).click());
    expect(saved.status()).toBe(200);
    expect((await settingsSaved).status()).toBe(200);
    await expect(editor).toBeHidden();
    await page.reload();
    const summary = page.getByText("Institution", { exact: true }).locator("..");
    await expect(summary).toContainText("Manual");
    await readBack(EDIT_ACCOUNT, renamed, {
      stored: () => stored("name"),
      page: () => shownText(page.getByText(new RegExp(`^${renamed}( mutant)?$`)).first()),
    });
    expect(await stored("institution")).toBe("");
    expect(await stored("exclude_from_net_worth")).toBe("true");
    expect(await stored("balance")).toBe("250.00");
    expect(await audited("UPDATE")).toBe("2");

    // Someone else renames it within the same millisecond as the version being edited. The save is still refused.
    await openEditor();
    await editor.getByLabel("Account Name").fill("My late name");
    await withFixtureClient((client) => client.query(
      "UPDATE accounts SET name = 'Shared travel', updated_at = updated_at + interval '1 microsecond' WHERE id = $1 AND household_id = $2", [accountId, householdId]));
    const refused = await submitStep(page, { ...EDIT_ACCOUNT, name: "account-edit-refused" },
      () => editor.getByRole("button", { name: "Save Changes" }).click());
    expect(refused.status()).toBe(409);
    await expect(editor.getByRole("alert")).toContainText("changed elsewhere");
    await expect(editor.getByLabel("Account Name")).toHaveValue("My late name");
    expect(await stored("name")).toBe("Shared travel");
    expect(await audited("UPDATE")).toBe("2");
    await editor.getByRole("button", { name: "Load latest details" }).click();
    await expect(editor.getByLabel("Account Name")).toHaveValue("Shared travel");

    // The version just loaded is accepted at once.
    await editor.getByLabel("Account Name").fill("Agreed name");
    const agreed = await submitStep(page, { ...EDIT_ACCOUNT, name: "account-edit-agreed" },
      () => editor.getByRole("button", { name: "Save Changes" }).click());
    expect(agreed.status()).toBe(200);
    await expect(editor).toBeHidden();
    expect(await stored("name")).toBe("Agreed name");
    expect(await audited("UPDATE")).toBe("3");

    // Deleting asks for the password, then leaves the page for the account list.
    await openEditor();
    await editor.getByRole("button", { name: "Delete account" }).click();
    const challenged = await submitStep(page, { ...DELETE_ACCOUNT, name: "account-delete-challenge" },
      () => editor.getByRole("button", { name: "Confirm Delete" }).click());
    expect(challenged.status()).toBe(401);
    expect(await audited("DELETE")).toBe("0");
    const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
    await stepUp.getByLabel("Password", { exact: true }).fill(fixture.password);
    const deleted = await submitStep(page, DELETE_ACCOUNT, () => stepUp.getByRole("button", { name: "Confirm", exact: true }).click());
    expect(deleted.status()).toBe(200);
    expect(new URL(deleted.url()).pathname).toBe(`/api/accounts/${accountId}`);
    await expect(page).toHaveURL(/\/accounts$/);
    await expect(page.getByText("Failed to load account")).toHaveCount(0);
    await expect(page.getByText("Agreed name")).toHaveCount(0);
    expect(await storedValue("SELECT (deleted_at IS NOT NULL)::text AS value FROM accounts WHERE id = $1", [accountId])).toBe("true");
    expect(await audited("DELETE")).toBe("1");
  });
