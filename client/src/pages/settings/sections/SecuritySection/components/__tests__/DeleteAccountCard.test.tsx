import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AccountErasureOfflineError, useAccountErasure, useForgetErasurePassword } from "@/hooks/useAccountErasure";
import { clearCsrfToken } from "@/lib/api";
import { DeleteAccountCard } from "../DeleteAccountCard";

// AH-08 (d): the settings screen has a caller for POST /api/settings/account/delete.
const erase = {
  mutate: vi.fn(),
  reset: vi.fn(),
  acknowledgeUnconfirmed: vi.fn(),
  isPending: false,
  isError: false,
  isSuccess: false,
  unconfirmed: false,
  error: null as Error | null,
};
const forget = vi.fn();
vi.mock("@/hooks/useAccountErasure", async (original) => ({
  ...await original<typeof import("@/hooks/useAccountErasure")>(),
  useAccountErasure: vi.fn(),
  useForgetErasurePassword: vi.fn(),
}));

async function openDialog() {
  const user = userEvent.setup();
  render(<DeleteAccountCard />);
  await user.click(screen.getByRole("button", { name: "Delete my account" }));
  return user;
}

describe("DeleteAccountCard", () => {
  let wasOnline: boolean;

  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    vi.clearAllMocks();
    Object.assign(erase, { isPending: false, isError: false, unconfirmed: false, error: null });
    vi.mocked(useAccountErasure).mockReturnValue(erase);
    vi.mocked(useForgetErasurePassword).mockReturnValue(forget);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearCsrfToken();
    onlineManager.setOnline(wasOnline);
  });

  it("states what erasure deletes and that it cannot be undone", () => {
    render(<DeleteAccountCard />);

    expect(screen.getByText(/only member of your household, the household and all of its financial records are deleted/)).toBeInTheDocument();
    expect(screen.getByText(/ownership passes to the most senior remaining member/)).toBeInTheDocument();
    expect(screen.getByText(/This cannot be undone/)).toBeInTheDocument();
  });

  it("erases only with the password and the typed confirmation", async () => {
    const user = await openDialog();
    const submit = screen.getByRole("button", { name: "Permanently delete account" });

    await user.type(screen.getByLabelText("Current password"), "Synthetic-Password-1");
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "delete");
    expect(submit).toBeDisabled();
    await user.clear(screen.getByLabelText("Type DELETE to confirm"));
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    await user.click(submit);

    expect(erase.mutate).toHaveBeenCalledWith("Synthetic-Password-1");
  });

  it("blocks a stale submit when the browser goes offline and waits for a fresh click after reconnect", async () => {
    const user = await openDialog();
    const submit = screen.getByRole("button", { name: "Permanently delete account" });
    await user.type(screen.getByLabelText("Current password"), "Synthetic-Password-1");
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    expect(submit).toBeEnabled();

    // Change the live browser state before the offline event can update the button.
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    fireEvent.submit(submit.closest("form")!);
    expect(erase.mutate).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(submit).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(/requires an internet connection/i);

    connection.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(submit).toBeEnabled();
    expect(erase.mutate).not.toHaveBeenCalled();
    await user.click(submit);
    expect(erase.mutate).toHaveBeenCalledExactlyOnceWith("Synthetic-Password-1");
  });

  it("updates an offline refusal after reconnect without submitting", async () => {
    onlineManager.setOnline(false);
    Object.assign(erase, { isError: true, error: new AccountErasureOfflineError() });
    await openDialog();

    expect(screen.getByRole("status")).toHaveTextContent(/requires an internet connection/i);
    act(() => onlineManager.setOnline(true));
    expect(screen.getByRole("status")).toHaveTextContent("The deletion request was not sent. You can submit the form again.");
    expect(erase.mutate).not.toHaveBeenCalled();
  });

  it("keeps the account and forgets the password when the person backs out", async () => {
    const user = await openDialog();
    await user.type(screen.getByLabelText("Current password"), "Synthetic-Password-1");

    await user.click(screen.getByRole("button", { name: "Keep my account" }));

    expect(erase.mutate).not.toHaveBeenCalled();
    expect(forget).toHaveBeenCalled();
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
  });

  it("says the account was not deleted when the password is wrong", async () => {
    Object.assign(erase, { isError: true, error: Object.assign(new Error("Password is incorrect"), { code: "INVALID_CREDENTIALS", status: 401 }) });

    await openDialog();

    expect(screen.getByRole("alert")).toHaveTextContent("Your account was not deleted. The password is incorrect.");
  });

  it.each([
    ["STEP_UP_REQUIRED", 401, "Confirm your password to continue."],
    ["CSRF_INVALID", 403, "Your session needs refreshing. Reload the page and try again."],
  ])("keeps the explicit refusal guidance for %s", async (code, status, message) => {
    Object.assign(erase, { isError: true, error: Object.assign(new Error("Raw server text"), { code, status }) });

    await openDialog();

    expect(screen.getByRole("alert")).toHaveTextContent(`Your account was not deleted. ${message}`);
  });

  it.each([
    { kind: "network error", error: new TypeError("Raw network detail") },
    { kind: "server failure", error: Object.assign(new Error("Raw server detail"), { code: "INTERNAL_ERROR", status: 500 }) },
  ])("asks the user to check sign-in after a $kind with an unknown outcome", async ({ error }) => {
    const user = userEvent.setup();
    const { rerender } = render(<DeleteAccountCard />);
    await user.click(screen.getByRole("button", { name: "Delete my account" }));
    await user.type(screen.getByLabelText("Current password"), "Synthetic-Password-1");
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    const submit = screen.getByRole("button", { name: "Permanently delete account" });
    expect(submit).toBeEnabled();

    Object.assign(erase, { isError: true, unconfirmed: true, error });
    rerender(<DeleteAccountCard />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/couldn’t confirm whether your account was deleted/i);
    expect(alert).toHaveTextContent(/check whether you can still sign in/i);
    expect(alert).not.toHaveTextContent(/your account was not deleted|raw .* detail/i);
    expect(submit).toBeDisabled();
    expect(screen.getByLabelText("Current password")).toHaveValue("");
    const form = submit.closest("form")!;
    expect(within(form).getByRole("button", { name: "Close" })).toBeEnabled();
    expect(within(form).queryByRole("button", { name: "Keep my account" })).not.toBeInTheDocument();
    fireEvent.submit(form);
    expect(erase.mutate).not.toHaveBeenCalled();
  });

  it("shows a remounted request as pending, then requires acknowledgment if the response is lost", async () => {
    const hooks = await vi.importActual<typeof import("@/hooks/useAccountErasure")>("@/hooks/useAccountErasure");
    vi.mocked(useAccountErasure).mockImplementation(hooks.useAccountErasure);
    vi.mocked(useForgetErasurePassword).mockImplementation(hooks.useForgetErasurePassword);

    const delayedResponse = Promise.withResolvers<Response>();
    const post = vi.fn<(init?: RequestInit) => Promise<Response>>()
      .mockReturnValueOnce(delayedResponse.promise)
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: false,
        error: { code: "INVALID_CREDENTIALS", message: "Password is incorrect" },
      }), { status: 401 }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === "/api/csrf-token") return new Response(JSON.stringify({ csrfToken: "test-csrf" }));
      if (String(input) === "/api/settings/account/delete" && init?.method === "POST") return post(init);
      throw new Error("Unexpected fetch");
    });
    const client = new QueryClient();
    const mount = () => render(<QueryClientProvider client={client}><DeleteAccountCard /></QueryClientProvider>);
    const user = userEvent.setup();
    const open = () => user.click(screen.getByRole("button", { name: "Delete my account" }));
    const submitWith = async (password: string) => {
      await user.type(screen.getByLabelText("Current password"), password);
      await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
      await user.click(screen.getByRole("button", { name: "Permanently delete account" }));
    };

    const original = mount();
    await open();
    await submitWith("Synthetic-Original-Password");
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    original.unmount();
    expect(client.getMutationCache().getAll()).toHaveLength(0);

    mount();
    await open();
    const pending = screen.getByRole("button", { name: "Deleting…" });
    expect(pending).toBeDisabled();
    expect(screen.getByLabelText("Current password")).toBeDisabled();
    expect(screen.getByLabelText("Current password")).toHaveValue("");
    fireEvent.submit(pending.closest("form")!);
    expect(post).toHaveBeenCalledTimes(1);

    await act(async () => {
      delayedResponse.reject(new TypeError("Synthetic lost response"));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/check whether you can still sign in/i);
    // Closing the dialog via Escape leaves the guidance available on reopening.
    await user.keyboard("{Escape}");
    await open();
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn’t confirm whether your account was deleted/i);
    const blocked = screen.getByRole("button", { name: "Permanently delete account" });
    expect(blocked).toBeDisabled();
    const form = blocked.closest("form")!;
    fireEvent.submit(form);
    expect(post).toHaveBeenCalledTimes(1);

    await user.click(within(form).getByRole("button", { name: "Close" }));
    await open();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Current password")).toHaveValue("");
    expect(post).toHaveBeenCalledTimes(1);
    await submitWith("Synthetic-Fresh-Password");

    expect(await screen.findByRole("alert")).toHaveTextContent("Your account was not deleted. The password is incorrect.");
    expect(screen.getByRole("button", { name: "Permanently delete account" })).toBeEnabled();
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(post.mock.calls[1][0]?.body))).toEqual({ password: "Synthetic-Fresh-Password" });
  });
});
