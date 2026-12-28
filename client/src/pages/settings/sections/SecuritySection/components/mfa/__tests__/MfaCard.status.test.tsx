/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MFA_STATUS_QUERY_KEY } from "@/hooks/useMfaManagement";
import type { MfaStatus } from "@/hooks/useSecurity";
import { clearCsrfToken } from "@/lib/api";
import SecuritySection from "../../..";

// Keep the real MFA card, warning, dialog and hooks. Other settings cards have separate reads.
vi.mock("../../EmailPasswordCard", () => ({ EmailPasswordCard: () => null }));
vi.mock("../../SessionsCard", () => ({ SessionsCard: () => null }));
vi.mock("../../LoginHistoryCard", () => ({ LoginHistoryCard: () => null }));
vi.mock("../../PersonalDataExportCard", () => ({ PersonalDataExportCard: () => null }));
vi.mock("../../DeleteAccountCard", () => ({ DeleteAccountCard: () => null }));

const statusUrl = "/api/settings/security/mfa/status";
const readStatus = `GET ${statusUrl}`;
const offlineCopy = "Waiting for a connection to load two-step verification settings.";
const offlineActionsCopy = "You're offline. Reconnect to change two-step verification settings.";
const offlineDialogCopy = "You're offline. Reconnect to send a code or submit this change.";
const retryName = "Retry loading two-step verification";
const enableName = "Turn on two-step verification";
const warning = "Low MFA Backup Codes";
const off: MfaStatus = {
  mfaEnabled: false, backupCodesRemaining: 0, lowCodesWarning: false, canDisable: false,
  policy: { required: true, state: "grace", graceEndsAt: "2026-12-31T12:00:00Z", daysRemaining: 3 },
};
const lowCodes: MfaStatus = {
  mfaEnabled: true, backupCodesRemaining: 2, lowCodesWarning: true, canDisable: false,
  policy: { required: true, state: "compliant" },
};
const statusResponse = (data: MfaStatus) => Response.json({ success: true, data });

function mockStatusReads(...replies: Array<Response | Promise<Response>>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push(request);
    const reply = replies.shift();
    if (request !== readStatus || !reply) throw new Error(`Unexpected request: ${request}`);
    return reply;
  }));
  return calls;
}

function renderSecurity() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><SecuritySection /></QueryClientProvider>);
  return client;
}

function expectNoStatusOrActions() {
  expect(screen.queryByText(/^(On|Off)$/)).not.toBeInTheDocument();
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /turn on two-step verification|^Turn off$|create new backup codes/i })).not.toBeInTheDocument();
}

describe("two-step verification status reads", () => {
  let wasOnline: boolean;
  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    clearCsrfToken();
  });
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(wasOnline);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows a waiting status on cold offline mount and shows Off only after the GET confirms it", async () => {
    const firstRead = Promise.withResolvers<Response>();
    const calls = mockStatusReads(firstRead.promise);
    onlineManager.setOnline(false);
    const client = renderSecurity();

    await waitFor(() => expect(client.getQueryState(MFA_STATUS_QUERY_KEY)?.fetchStatus).toBe("paused"));
    expect(screen.getByText(offlineCopy)).toHaveAttribute("role", "status");
    expectNoStatusOrActions();
    expect(calls).toEqual([]);

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(calls).toEqual([readStatus]));
    expectNoStatusOrActions();
    await act(async () => { firstRead.resolve(statusResponse(off)); });

    expect(await screen.findByText("Off", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: enableName })).toBeEnabled();
    expect(screen.getByText(/will be required from.*3 days left/)).toBeVisible();
    expect(calls).toEqual([readStatus]);
  });

  it.each([true, false])("withholds cached status and the warning through a failed refresh, then recovers to enabled=%s", async (enabled) => {
    const refresh = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    const calls = mockStatusReads(statusResponse(lowCodes), refresh.promise, retry.promise);
    const client = renderSecurity();
    const user = userEvent.setup();
    expect(await screen.findByText(warning)).toBeVisible();
    expect(screen.getByText("2 backup codes left")).toBeVisible();

    await act(async () => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey: MFA_STATUS_QUERY_KEY });
    });
    expect(await screen.findByText(offlineCopy)).toHaveAttribute("role", "status");
    expectNoStatusOrActions();
    expect(calls).toEqual([readStatus]);

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(calls).toEqual([readStatus, readStatus]));
    expectNoStatusOrActions();
    await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't load your two-step verification settings.");
    expectNoStatusOrActions();

    const retryButton = screen.getByRole("button", { name: retryName });
    await user.click(retryButton);
    await waitFor(() => expect(retryButton).toBeDisabled());
    await user.click(retryButton);
    expect(calls).toEqual([readStatus, readStatus, readStatus]);
    expectNoStatusOrActions();
    await act(async () => { retry.resolve(statusResponse(enabled ? { ...lowCodes, backupCodesRemaining: 1 } : off)); });

    expect(await screen.findByText(enabled ? "On" : "Off", { exact: true })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    if (enabled) {
      expect(screen.getByText("1 backup code left")).toBeVisible();
      expect(screen.getByText(warning)).toBeVisible();
      expect(screen.getByRole("button", { name: "Create new backup codes" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
    } else {
      expect(screen.getByRole("button", { name: enableName })).toBeEnabled();
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    }
    expect(calls).toEqual([readStatus, readStatus, readStatus]);
  });

  it.each([
    { label: enableName, submit: "Turn on", status: off },
    { label: "Create new backup codes", submit: "Create new codes", status: lowCodes },
    { label: "Turn off", submit: "Turn off", status: { ...lowCodes, canDisable: true } },
  ])("blocks offline entry, code sends and submits for $label without replaying them", async ({ label, submit, status }) => {
    const calls = mockStatusReads(statusResponse(status));
    const client = renderSecurity();
    const user = userEvent.setup();
    const open = await screen.findByRole("button", { name: label });
    expect(client.getQueryState(MFA_STATUS_QUERY_KEY)?.fetchStatus).toBe("idle");

    act(() => {
      onlineManager.setOnline(false);
      open.click();
    });
    expect(screen.getByText(offlineActionsCopy)).toHaveAttribute("role", "status");
    expect(open).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(warning)).not.toBeInTheDocument();

    await act(async () => { onlineManager.setOnline(true); });
    await user.click(open);
    const dialog = await screen.findByRole("dialog");
    const code = within(dialog).getByLabelText("6-digit code from your email");
    const password = within(dialog).queryByLabelText("Current password");
    if (password) await user.type(password, "SyntheticOfflinePassword1!");
    await user.type(code, "246810");
    const send = within(dialog).getByRole("button", { name: "Send code" });
    const submitButton = within(dialog).getByRole("button", { name: submit });
    const form = code.closest("form");
    if (!form) throw new Error("Expected an MFA action form");
    expect(submitButton).toBeEnabled();

    act(() => {
      onlineManager.setOnline(false);
      send.click();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(within(dialog).getByText(offlineDialogCopy)).toHaveAttribute("role", "status");
    expect(send).toBeDisabled();
    expect(submitButton).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(within(dialog).queryByText(/Sending\.\.\.|Checking\.\.\./)).not.toBeInTheDocument();
    expect(client.getMutationCache().getAll()).toEqual([]);

    await act(async () => { onlineManager.setOnline(true); });
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(send).toBeEnabled();
    expect(submitButton).toBeEnabled();
    expect(code).toHaveValue("246810");
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(calls).toEqual([readStatus]);
  });

  it.each([
    { label: enableName, submit: "Turn on", initial: off, changed: lowCodes },
    { label: "Create new backup codes", submit: "Create new codes", initial: lowCodes, changed: off },
    { label: "Turn off", submit: "Turn off", initial: { ...lowCodes, canDisable: true }, changed: lowCodes },
  ])("rechecks eligibility for an open $label form after a paused and refused status read", async ({ label, submit, initial, changed }) => {
    const refresh = Promise.withResolvers<Response>();
    const recovery = Promise.withResolvers<Response>();
    const updated = Promise.withResolvers<Response>();
    const calls = mockStatusReads(statusResponse(initial), refresh.promise, recovery.promise, updated.promise);
    const client = renderSecurity();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: label }));
    const dialog = await screen.findByRole("dialog");
    const code = within(dialog).getByLabelText("6-digit code from your email");
    const password = within(dialog).queryByLabelText("Current password");
    if (password) await user.type(password, "SyntheticRefreshPassword1!");
    await user.type(code, "246810");
    const send = within(dialog).getByRole("button", { name: "Send code" });
    const submitButton = within(dialog).getByRole("button", { name: submit });
    const form = code.closest("form");
    if (!form) throw new Error("Expected an MFA action form");
    expect(send).toBeEnabled();
    expect(submitButton).toBeEnabled();
    const tryActions = () => {
      send.click();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    };
    const expectBlocked = () => {
      expect(screen.getByRole("dialog")).toBe(dialog);
      expect(send).toBeDisabled();
      expect(submitButton).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled();
      expect(client.getMutationCache().getAll()).toEqual([]);
    };

    await act(async () => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey: MFA_STATUS_QUERY_KEY });
    });
    expect(within(dialog).getByText(offlineDialogCopy)).toBeVisible();
    expectBlocked();

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(calls).toEqual([readStatus, readStatus]));
    await waitFor(() => expectBlocked());
    act(tryActions);
    expectBlocked();
    await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
    expect(await within(dialog).findByText(/status could not be verified/i)).toBeVisible();
    act(tryActions);
    expectBlocked();

    await act(async () => { void client.invalidateQueries({ queryKey: MFA_STATUS_QUERY_KEY }); });
    await waitFor(() => expect(calls).toEqual([readStatus, readStatus, readStatus]));
    expectBlocked();
    await act(async () => { recovery.resolve(statusResponse(initial)); });
    await waitFor(() => expect(submitButton).toBeEnabled());
    expect(send).toBeEnabled();
    expect(code).toHaveValue("246810");

    act(() => {
      void client.invalidateQueries({ queryKey: MFA_STATUS_QUERY_KEY });
      tryActions();
    });
    await waitFor(() => expect(calls).toEqual([readStatus, readStatus, readStatus, readStatus]));
    expectBlocked();
    await act(async () => { updated.resolve(statusResponse(changed)); });
    expect(await within(dialog).findByText(/this action is no longer available/i)).toBeVisible();
    act(tryActions);
    expectBlocked();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(calls).toEqual([readStatus, readStatus, readStatus, readStatus]);
  });

  it("keeps one-time codes through a disconnect during enrolment and a failed status refresh", async () => {
    const confirm = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<Response>();
    const codes = ["AAAA1111", "BBBB2222"];
    const calls: string[] = [];
    const enable = "/api/settings/security/mfa/enable";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = `${init?.method ?? "GET"} ${String(input)}`;
      calls.push(request);
      if (request === readStatus) return calls.length === 1 ? statusResponse(off) : refresh.promise;
      if (request === "GET /api/csrf-token") return Response.json({ csrfToken: "test-csrf" });
      if (request === `POST ${enable}`) return Response.json({ success: true, data: { codeSent: true } });
      if (request === `POST ${enable}/confirm`) return confirm.promise;
      throw new Error(`Unexpected request: ${request}`);
    }));
    const client = renderSecurity();
    const user = userEvent.setup();
    const copyCodes = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(await screen.findByRole("button", { name: enableName }));
    const dialog = await screen.findByRole("dialog", { name: enableName });
    await user.click(within(dialog).getByRole("button", { name: "Send code" }));
    await within(dialog).findByRole("button", { name: "Resend code" });
    await user.type(within(dialog).getByLabelText("6-digit code from your email"), "246810");
    await user.click(within(dialog).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(calls).toContain(`POST ${enable}/confirm`));
    await act(async () => { onlineManager.setOnline(false); });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => { confirm.resolve(Response.json({ success: true, data: { backupCodes: codes } })); });

    const list = await within(dialog).findByRole("list", { name: "Backup codes" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual(codes);
    await user.click(within(dialog).getByRole("button", { name: "Copy codes" }));
    expect(copyCodes).toHaveBeenCalledWith(codes.join("\n"));
    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(client.getQueryState(MFA_STATUS_QUERY_KEY)?.fetchStatus).toBe("fetching"));
    await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
    await waitFor(() => expect(client.getQueryState(MFA_STATUS_QUERY_KEY)?.status).toBe("error"));
    expect(screen.getByRole("dialog", { name: "Save your backup codes" })).toBe(dialog);
    expect(list).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Done" })).toBeDisabled();
    await act(async () => { onlineManager.setOnline(false); });
    await user.click(within(dialog).getByLabelText("I've saved these codes somewhere safe"));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(codes[0])).not.toBeInTheDocument();
    expect(calls).toEqual([readStatus, "GET /api/csrf-token", `POST ${enable}`, `POST ${enable}/confirm`, readStatus]);
  });
});
