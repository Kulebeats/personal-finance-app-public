import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityStatus } from "@/hooks/useSecurity";
import { clearCsrfToken } from "@/lib/csrf";
import { EmailPasswordCard } from "../EmailPasswordCard";

const statusUrl = "/api/settings/security";
const statusKey = ["security-status"];
const waiting = "Waiting for a connection to load email status.";
const loading = "Loading email status…";
const unavailable = "Email status could not be loaded.";
const retryButton = "Retry loading email status";
const dialogName = "Change Email Address";
const unavailablePassword = "Password changes are unavailable until security status is loaded.";
const verified: SecurityStatus = {
  email: "member@example.test",
  emailVerified: true,
  pendingEmail: null,
  hasPassword: true,
  emailServiceConfigured: true,
  createdAt: "2026-07-05T13:00:00.000Z",
};
const pending = { ...verified, pendingEmail: "pending@example.test" };

function statusResponse(status: SecurityStatus) {
  return Response.json({ success: true, data: status });
}

function refuseStatus() {
  return Response.json({ error: { message: "Synthetic private server detail" } }, { status: 503 });
}

function interceptReads(...replies: Array<Promise<Response> | Response>) {
  const read = vi.fn<() => Promise<Response>>();
  for (const reply of replies) read.mockImplementationOnce(async () => reply);
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url !== statusUrl || (init?.method ?? "GET") !== "GET") throw new Error("Unexpected request");
    return read();
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function expectOnlyReads(client: QueryClient, fetcher: ReturnType<typeof interceptReads>, count: number) {
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"]))
    .toEqual(Array.from({ length: count }, () => [statusUrl, "GET"]));
  expect(client.getMutationCache().getAll()).toHaveLength(0);
}

function expectEmailControlsHidden() {
  expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeInTheDocument();
  expect(screen.queryByText(/^(Verified|Unverified)$/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /edit email|verification email|resend verification|cancel change/i }))
    .not.toBeInTheDocument();
}

describe("EmailPasswordCard security status", () => {
  let client: QueryClient;
  let wasOnline: boolean;

  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  });

  afterEach(() => {
    cleanup();
    client.clear();
    clearCsrfToken();
    onlineManager.setOnline(wasOnline);
    focusManager.setFocused(undefined);
    vi.unstubAllGlobals();
  });

  function mount() {
    render(<QueryClientProvider client={client}><EmailPasswordCard /></QueryClientProvider>);
  }

  it("waits while the first read is paused and shows genuine unverified status after reconnect", async () => {
    const reply = Promise.withResolvers<Response>();
    const fetcher = interceptReads(reply.promise);
    onlineManager.setOnline(false);
    mount();

    expect(await screen.findByText(waiting)).toHaveAttribute("role", "status");
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("paused");
    expectEmailControlsHidden();
    expect(screen.getByText(unavailablePassword)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();
    expectOnlyReads(client, fetcher, 0);

    await act(async () => { onlineManager.setOnline(true); });
    expect(await screen.findByText(loading)).toHaveAttribute("role", "status");
    expectEmailControlsHidden();
    await act(async () => { reply.resolve(statusResponse({ ...verified, emailVerified: false })); });

    expect(await screen.findByText(verified.email)).toBeVisible();
    expect(screen.getByText("Unverified", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Send verification email" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Edit email" })).toBeEnabled();
    expectOnlyReads(client, fetcher, 1);
  });

  it("shows a safe initial failure and retries only the security GET", async () => {
    const retry = Promise.withResolvers<Response>();
    const fetcher = interceptReads(refuseStatus(), retry.promise);
    const user = userEvent.setup();
    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(unavailable);
    expect(screen.queryByText("Synthetic private server detail")).not.toBeInTheDocument();
    expectEmailControlsHidden();
    expect(screen.getByText(unavailablePassword)).toBeVisible();
    await user.click(screen.getByRole("button", { name: retryButton }));
    expect(await screen.findByText(loading)).toHaveAttribute("role", "status");
    expectEmailControlsHidden();
    expectOnlyReads(client, fetcher, 2);

    await act(async () => { retry.resolve(statusResponse(verified)); });
    expect(await screen.findByText("Verified", { exact: true })).toBeVisible();
    expect(screen.getByText("Change your account password")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Send verification email" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expectOnlyReads(client, fetcher, 2);
  });

  it("withdraws previously loaded email information through a paused refresh, cached failure, and Retry", async () => {
    const refresh = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    const recovered = { ...verified, email: "recovered@example.test" };
    const fetcher = interceptReads(statusResponse(pending), refresh.promise, retry.promise);
    const user = userEvent.setup();
    mount();

    expect(await screen.findByText(`Pending: ${pending.pendingEmail}`)).toBeVisible();
    const resend = screen.getByRole("button", { name: "Resend verification" });
    const cancel = screen.getByRole("button", { name: "Cancel change" });
    expect(resend).toBeEnabled();
    expect(cancel).toBeEnabled();
    await user.type(screen.getByLabelText("Current Password", { exact: true }), "Existing-Password-1");
    await user.type(screen.getByLabelText("New Password", { exact: true }), "Independent-Password-1");
    await user.type(screen.getByLabelText("Confirm Password", { exact: true }), "Independent-Password-1");
    expect(screen.getByRole("button", { name: "Update Password" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Edit email" }));
    const dialog = within(screen.getByRole("dialog", { name: dialogName }));
    await user.type(dialog.getByLabelText("New Email"), "draft@example.test");
    await user.type(dialog.getByLabelText("Current Password"), "Email-Dialog-Password-1");
    const sendVerification = dialog.getByRole("button", { name: "Send Verification" });
    expect(sendVerification).toBeEnabled();

    await act(async () => {
      onlineManager.setOnline(false);
      sendVerification.click();
      resend.click();
      cancel.click();
    });
    expect(await screen.findByText(waiting)).toBeVisible();
    expectEmailControlsHidden();
    expect(screen.queryByText(pending.email)).not.toBeInTheDocument();
    expect(screen.queryByText(`Pending: ${pending.pendingEmail}`)).not.toBeInTheDocument();
    expect(screen.getByText(unavailablePassword)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("idle");
    expectOnlyReads(client, fetcher, 1);

    await act(async () => { void client.invalidateQueries({ queryKey: statusKey }); });
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("paused");
    await act(async () => { onlineManager.setOnline(true); });
    expect(await screen.findByText(loading)).toBeVisible();
    expectEmailControlsHidden();
    expect(screen.queryByText(pending.email)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();
    await act(async () => { refresh.resolve(refuseStatus()); });
    expect(await screen.findByRole("alert")).toHaveTextContent(unavailable);
    expect(client.getQueryData(statusKey)).toEqual(pending);
    expectEmailControlsHidden();
    expect(screen.queryByText(pending.email)).not.toBeInTheDocument();
    expect(screen.getByText(unavailablePassword)).toBeVisible();
    expect(screen.queryByText("Change your account password")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();
    expect(screen.getByLabelText("New Password", { exact: true })).toHaveValue("Independent-Password-1");

    await user.click(screen.getByRole("button", { name: retryButton }));
    expect(await screen.findByText(loading)).toBeVisible();
    expectEmailControlsHidden();
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();
    await act(async () => { retry.resolve(statusResponse(recovered)); });
    expect(await screen.findByText(recovered.email)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Current Password", { exact: true })).toHaveValue("Existing-Password-1");
    expect(screen.getByLabelText("New Password", { exact: true })).toHaveValue("Independent-Password-1");
    expect(screen.getByLabelText("Confirm Password", { exact: true })).toHaveValue("Independent-Password-1");
    expect(screen.getByRole("button", { name: "Update Password" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Edit email" }));
    const reopened = within(screen.getByRole("dialog", { name: dialogName }));
    expect(reopened.getByLabelText("New Email")).toHaveValue("");
    expect(reopened.getByLabelText("Current Password")).toHaveValue("");
    expect(reopened.getByRole("button", { name: "Send Verification" })).toBeDisabled();
    expectOnlyReads(client, fetcher, 3);
  });

  it("withholds cached credentials on remount while a read paused without the card is still resuming", async () => {
    const resumed = Promise.withResolvers<Response>();
    const fetcher = interceptReads(statusResponse(pending), resumed.promise);
    const tree = (showCard: boolean) => (
      <QueryClientProvider client={client}>{showCard && <EmailPasswordCard />}</QueryClientProvider>
    );
    const view = render(tree(true));

    expect(await screen.findByText(pending.email)).toBeVisible();
    view.rerender(tree(false));
    await act(async () => {
      onlineManager.setOnline(false);
      void client.refetchQueries({ queryKey: statusKey, type: "all" });
    });
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("paused");
    expectOnlyReads(client, fetcher, 1);

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(client.getQueryState(statusKey)?.fetchStatus).toBe("fetching"));
    expect(client.getQueryData(statusKey)).toEqual(pending);
    view.rerender(tree(true));
    expect(await screen.findByText(loading)).toBeVisible();
    expectEmailControlsHidden();
    expect(screen.queryByText(pending.email)).not.toBeInTheDocument();
    expect(screen.queryByText(`Pending: ${pending.pendingEmail}`)).not.toBeInTheDocument();
    expect(screen.getByText(unavailablePassword)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();

    await act(async () => { resumed.resolve(statusResponse(verified)); });
    expect(await screen.findByText(verified.email)).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit email" })).toBeEnabled();
    expect(screen.queryByText(`Pending: ${pending.pendingEmail}`)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeInTheDocument();
    expectOnlyReads(client, fetcher, 2);
  });

  it("explains the current password requirement without offering creation for a passwordless account", async () => {
    const fetcher = interceptReads(statusResponse({ ...pending, hasPassword: false }));
    mount();

    expect(await screen.findByText("This account has no password. Password changes require a current password.")).toBeVisible();
    expect(screen.queryByText(/create a password/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update Password" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Current Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit email" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resend verification" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel change" })).toBeEnabled();
    expectOnlyReads(client, fetcher, 1);
  });

  it("names each visibility control and preserves the update request for an account with a password", async () => {
    const passwordUrl = `${statusUrl}/password`;
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === statusUrl && method === "GET") return statusResponse(verified);
      if (url === "/api/csrf-token" && method === "GET") return Response.json({ csrfToken: "test-csrf" });
      if (url === passwordUrl && method === "PUT") return Response.json({ success: true });
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetcher);
    const user = userEvent.setup();
    client.setQueryDefaults(statusKey, { staleTime: Infinity });
    mount();

    expect(await screen.findByText("Change your account password")).toBeVisible();
    for (const [field, control, value] of [
      ["Current Password", "current password", "Existing-Password-1"],
      ["New Password", "new password", "Replacement-Password-2"],
      ["Confirm Password", "password confirmation", "Replacement-Password-2"],
    ]) {
      const input = screen.getByLabelText(field, { exact: true });
      expect(input).toHaveAttribute("type", "password");
      await user.type(input, value);
      await user.click(screen.getByRole("button", { name: `Show ${control}` }));
      expect(input).toHaveAttribute("type", "text");
      await user.click(screen.getByRole("button", { name: `Hide ${control}` }));
      expect(input).toHaveAttribute("type", "password");
    }
    expectOnlyReads(client, fetcher, 1);

    const update = screen.getByRole("button", { name: "Update Password" });
    expect(update).toBeEnabled();
    await act(async () => {
      onlineManager.setOnline(false);
      update.click();
    });
    expect(screen.getByRole("button", { name: "Update Password" })).toBeDisabled();
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("idle");
    expectOnlyReads(client, fetcher, 1);
    await act(async () => { onlineManager.setOnline(true); });
    expect(screen.getByRole("button", { name: "Update Password" })).toBeEnabled();
    expectOnlyReads(client, fetcher, 1);

    await user.click(screen.getByRole("button", { name: "Update Password" }));
    await waitFor(() => expect(screen.getByLabelText("New Password", { exact: true })).toHaveValue(""));
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"])).toEqual([
      [statusUrl, "GET"], ["/api/csrf-token", "GET"], [passwordUrl, "PUT"],
    ]);
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({
      currentPassword: "Existing-Password-1",
      newPassword: "Replacement-Password-2",
      confirmPassword: "Replacement-Password-2",
    });
  });

  it("keeps the email draft during online focus refresh and closes it if a later refresh fails", async () => {
    const refresh = Promise.withResolvers<Response>();
    const refused = Promise.withResolvers<Response>();
    const fetcher = interceptReads(statusResponse(verified), refresh.promise, refused.promise);
    const user = userEvent.setup();
    focusManager.setFocused(false);
    mount();

    await user.click(await screen.findByRole("button", { name: "Edit email" }));
    const dialog = screen.getByRole("dialog", { name: dialogName });
    const edit = within(dialog);
    const email = edit.getByLabelText("New Email");
    await user.type(email, "draft@example.test");
    await user.type(edit.getByLabelText("Current Password"), "Email-Dialog-Password-1");
    expect(edit.getByRole("button", { name: "Send Verification" })).toBeEnabled();
    await act(async () => { focusManager.setFocused(true); });
    await waitFor(() => expect(edit.getByRole("button", { name: "Send Verification" })).toBeDisabled());
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("fetching");
    expect(dialog).toBeVisible();
    expect(email).toHaveValue("draft@example.test");
    expect(edit.getByLabelText("Current Password")).toHaveValue("Email-Dialog-Password-1");
    expect(screen.queryByText(verified.email)).not.toBeInTheDocument();

    await act(async () => { refresh.resolve(statusResponse(verified)); });
    await waitFor(() => expect(edit.getByRole("button", { name: "Send Verification" })).toBeEnabled());
    expect(client.getQueryState(statusKey)?.fetchStatus).toBe("idle");
    expect(dialog).toBeVisible();
    expect(email).toHaveValue("draft@example.test");

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(dialog).toBeVisible();
    await act(async () => { refused.resolve(refuseStatus()); });
    expect(await screen.findByRole("alert")).toHaveTextContent(unavailable);
    expectEmailControlsHidden();
    expect(client.getQueryData(statusKey)).toEqual(verified);
    expectOnlyReads(client, fetcher, 3);
  });
});
