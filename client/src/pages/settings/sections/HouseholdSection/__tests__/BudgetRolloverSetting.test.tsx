import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { HouseholdRole } from "@shared/household-members";
import { budgetKeys } from "@/hooks/useBudgets";
import { householdPreferencesKey } from "@/hooks/useHouseholdPreferences";
import { clearCsrfToken, registerStepUpHandler } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { BudgetRolloverSetting } from "../components/BudgetRolloverSetting";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const preferencesUrl = "/api/settings/preferences";
const switchName = "Roll over unspent budget";
const retryName = "Retry loading budget rollover";
const waiting = "Waiting for a connection to load budget rollover.";
const loading = "Loading budget rollover.";
const offline = "You're offline. Reconnect to change budget rollover.";
const success = (data: unknown) => Response.json({ success: true, data });
const preferences = (value: unknown) => success({ preferences: value });
const rolloverSwitch = () => screen.findByRole("switch", { name: switchName });
const csrf = () => Response.json({ csrfToken: "rollover-test-csrf" });
const ownerRoster = (role: HouseholdRole = "owner") => success({ members: [{ userId: "actor", role, name: "Actor", joinedAt: null }] });

let client: QueryClient;
let wasOnline: boolean;

function renderSetting() {
  return render(<QueryClientProvider client={client}><BudgetRolloverSetting /></QueryClientProvider>);
}

function mount(replies: Array<Response | Promise<Response>>, role: HouseholdRole = "owner") {
  const preferenceReads = vi.fn(async () => {
    const response = replies.shift();
    if (!response) throw new Error("Unexpected preference GET");
    return response;
  });
  const getPaths: string[] = [];
  const writes: Array<{ url: string; method: string; body: BodyInit | null | undefined }> = [];
  const saved = vi.fn((): Response | Promise<Response> => { throw new Error("Unexpected preference PUT"); });
  const token = vi.fn((): Response | Promise<Response> => csrf());
  const profile = vi.fn(() => success({ profile: { id: "actor" } }));
  const roster = vi.fn(() => ownerRoster(role));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({ url, method, body: init?.body });
      if (url === preferencesUrl && method === "PUT") return saved();
      throw new Error(`Unexpected ${method} ${url}`);
    }
    getPaths.push(url);
    if (url === preferencesUrl) return preferenceReads();
    if (url === "/api/settings/profile") return profile();
    if (url === "/api/household/members") return roster();
    if (url === "/api/csrf-token") return token();
    throw new Error(`Unexpected GET ${url}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  return { ...renderSetting(), getPaths, preferenceReads, writes, saved, token, profile, roster };
}

function expectWithheld() {
  expect(screen.queryByRole("switch", { name: switchName })).not.toBeInTheDocument();
  expect(screen.queryByText(/^(On|Off)$/)).not.toBeInTheDocument();
  expect(client.getMutationCache().getAll()).toEqual([]);
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  registerStepUpHandler(null);
  onlineManager.setOnline(wasOnline);
  vi.unstubAllGlobals();
  clearCsrfToken();
});

describe("household budget rollover saves", () => {
  const off = { householdId: "household", autoRolloverBudget: false };
  const on = { ...off, autoRolloverBudget: true };
  const signIn = () => activateOperationLifetime(createOperationLifetime({ subject: "actor", household: "household" }));
  const progressKey = budgetKeys.progress(2026, 12, "2026-12-28");
  const progressInvalidated = () => client.getQueryState(progressKey)?.isInvalidated;

  function seedBudgetProgress() {
    client.setQueryData(progressKey, [{ id: "monthly-food", rolloverIn: { amount: "0.00", currency: "ZMW" } }]);
    expect(progressInvalidated()).toBe(false);
  }

  async function availableSwitch() {
    const toggle = await rolloverSwitch();
    await waitFor(() => expect(toggle).toBeEnabled());
    return toggle;
  }

  it.each([
    { name: "an unsuccessful envelope", reply: () => Response.json({ success: false, data: { preferences: on } }) },
    { name: "a missing preference", reply: () => success({}) },
    { name: "a null preference", reply: () => preferences(null) },
    { name: "a non-boolean flag", reply: () => preferences({ ...on, autoRolloverBudget: "true" }) },
    { name: "the opposite flag", reply: () => preferences(off) },
    { name: "an unbound preference", reply: () => preferences({ autoRolloverBudget: true }) },
    { name: "another household", reply: () => preferences({ ...on, householdId: "other" }) },
  ])("rechecks with a GET after $name without confirming the PUT", async ({ reply }) => {
    signIn();
    const recovery = Promise.withResolvers<Response>();
    const { saved, writes, preferenceReads } = mount([preferences(off), new Response(null, { status: 503 }), recovery.promise]);
    seedBudgetProgress();
    saved.mockReturnValueOnce(reply());
    fireEvent.click(await availableSwitch());
    expect(await screen.findByRole("alert")).toHaveTextContent("Budget rollover could not be loaded.");
    expect(toast.error).toHaveBeenCalledWith("The budget rollover change could not be confirmed.", expect.anything());
    expect(screen.queryByRole("switch", { name: switchName })).not.toBeInTheDocument();
    expect(client.getQueryData(householdPreferencesKey)).toBeUndefined();
    expect(progressInvalidated()).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: retryName }));
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("switch", { name: switchName })).not.toBeInTheDocument();
    await act(async () => { recovery.resolve(preferences(on)); });
    expect(await availableSwitch()).toBeChecked();
    expect(progressInvalidated()).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });

  it("withdraws an ambiguous save across a same-client remount and ignores the earlier GET", async () => {
    signIn();
    const put = Promise.withResolvers<Response>();
    const stale = Promise.withResolvers<Response>();
    const readback = Promise.withResolvers<Response>();
    const { saved, writes, preferenceReads, unmount } = mount([preferences(off), stale.promise, readback.promise]);
    saved.mockReturnValueOnce(put.promise);
    fireEvent.click(await availableSwitch());
    await waitFor(() => expect(writes).toHaveLength(1));
    unmount();

    act(() => { onlineManager.setOnline(false); });
    const offlineView = renderSetting();
    expect(await screen.findByText(offline)).toHaveAttribute("role", "status");
    await act(async () => { onlineManager.setOnline(true); });
    const pendingSwitch = await rolloverSwitch();
    expect(pendingSwitch).toBeDisabled();
    expect(pendingSwitch).not.toBeChecked();
    fireEvent.click(pendingSwitch);
    expect(writes).toHaveLength(1);
    let refresh!: Promise<void>;
    act(() => { refresh = client.refetchQueries({ queryKey: householdPreferencesKey, exact: true }); });
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(2));

    offlineView.unmount();
    await act(async () => { put.resolve(preferences(null)); });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The budget rollover change could not be confirmed.", expect.anything()));
    expect(client.getQueryData(householdPreferencesKey)).toBeUndefined();
    renderSetting();
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(3));

    const lateReply = preferences(off);
    const decode = vi.spyOn(lateReply, "json");
    await act(async () => { stale.resolve(lateReply); await refresh; });
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    await act(async () => { await decode.mock.results[0].value; });
    expect(client.getQueryData(householdPreferencesKey)).toBeUndefined();
    expect(screen.queryByRole("switch", { name: switchName })).not.toBeInTheDocument();
    await act(async () => { readback.resolve(preferences(on)); });
    expect(await availableSwitch()).toBeChecked();
    expect(writes).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("does not publish an acknowledgement across an observed editor refusal", async () => {
    signIn();
    const put = Promise.withResolvers<Response>();
    const readback = Promise.withResolvers<Response>();
    const { saved, writes, roster, preferenceReads } = mount([preferences(off), readback.promise]);
    seedBudgetProgress();
    saved.mockReturnValueOnce(put.promise);
    fireEvent.click(await availableSwitch());
    await waitFor(() => expect(writes).toHaveLength(1));

    roster.mockReturnValueOnce(new Response(null, { status: 403 }));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["householdMembers"], exact: true });
      await client.refetchQueries({ queryKey: ["householdMembers"], exact: true });
      put.resolve(preferences(on));
    });
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(householdPreferencesKey)).toBeUndefined();
    expect(progressInvalidated()).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("switch", { name: switchName })).not.toBeInTheDocument();
    await act(async () => { readback.resolve(preferences(off)); });
    expect(await availableSwitch()).not.toBeChecked();
    expect(writes).toHaveLength(1);
  });

  it.each(["disconnect", "role", "profile", "rollover", "retired session"] as const)("retires the held save after a change in %s", async (change) => {
    signIn();
    const held = Promise.withResolvers<Response>();
    const { token, saved, writes, roster, profile } = mount([preferences(off), preferences(on), preferences(off)]);
    seedBudgetProgress();
    token.mockReturnValueOnce(held.promise);
    fireEvent.click(await availableSwitch());
    await waitFor(() => expect(token).toHaveBeenCalledTimes(1));

    await act(async () => {
      if (change === "disconnect") {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      } else if (change === "role") {
        roster.mockReturnValueOnce(new Response(null, { status: 403 }));
        await client.refetchQueries({ queryKey: ["householdMembers"], exact: true });
        await client.refetchQueries({ queryKey: ["householdMembers"], exact: true });
      } else if (change === "profile") {
        profile.mockReturnValueOnce(success({ profile: { id: "other" } }));
        await client.refetchQueries({ queryKey: ["profile"], exact: true });
        await client.refetchQueries({ queryKey: ["profile"], exact: true });
      } else if (change === "rollover") {
        await client.refetchQueries({ queryKey: householdPreferencesKey, exact: true });
        await client.refetchQueries({ queryKey: householdPreferencesKey, exact: true });
      } else {
        signIn();
      }
      held.resolve(csrf());
    });

    const toggle = await availableSwitch();
    expect(toggle).not.toBeChecked();
    expect(writes).toEqual([]);
    expect(progressInvalidated()).toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
    saved.mockReturnValueOnce(preferences(on));
    fireEvent.click(toggle);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Budget rollover turned on"));
    expect(toggle).toBeChecked();
    expect(writes).toEqual([{ url: preferencesUrl, method: "PUT", body: JSON.stringify({ autoRolloverBudget: true }) }]);
  });

  it.each(["CSRF", "step-up"] as const)("does not send the %s retry after disconnect and reconnect", async (retry) => {
    signIn();
    const tokenReply = Promise.withResolvers<Response>();
    const verified = Promise.withResolvers<boolean>();
    const stepUp = vi.fn(() => verified.promise);
    registerStepUpHandler(stepUp);
    const { token, saved, writes } = mount([preferences(off)]);
    seedBudgetProgress();
    token.mockReturnValueOnce(csrf()).mockReturnValueOnce(tokenReply.promise);
    saved.mockReturnValueOnce(Response.json({ error: { code: retry === "CSRF" ? "CSRF_INVALID" : "STEP_UP_REQUIRED" } },
      { status: retry === "CSRF" ? 403 : 401 }));
    fireEvent.click(await availableSwitch());
    await waitFor(() => {
      if (retry === "CSRF") expect(token).toHaveBeenCalledTimes(2);
      else expect(stepUp).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      tokenReply.resolve(csrf());
      verified.resolve(true);
    });
    expect(await availableSwitch()).not.toBeChecked();
    expect(writes).toHaveLength(1);
    expect(progressInvalidated()).toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("permits a held save after a transient roster failure with the same editor", async () => {
    signIn();
    const held = Promise.withResolvers<Response>();
    const { token, saved, writes, roster } = mount([preferences(off)]);
    token.mockReturnValueOnce(held.promise);
    saved.mockReturnValueOnce(preferences(on));
    fireEvent.click(await availableSwitch());
    await waitFor(() => expect(token).toHaveBeenCalledTimes(1));
    roster.mockReturnValueOnce(new Response(null, { status: 503 }));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["householdMembers"], exact: true });
      held.resolve(csrf());
    });
    expect(await availableSwitch()).toBeChecked();
    expect(writes).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith("Budget rollover turned on");
  });

  it("keeps a confirmed save when a pre-acknowledgement GET returns late", async () => {
    signIn();
    const put = Promise.withResolvers<Response>();
    const stale = Promise.withResolvers<Response>();
    const initial = { ...off, showPendingTransactions: true };
    const { saved, writes, preferenceReads } = mount([preferences(initial), stale.promise, preferences(off)]);
    seedBudgetProgress();
    saved.mockReturnValueOnce(put.promise);
    fireEvent.click(await availableSwitch());
    await waitFor(() => expect(writes).toHaveLength(1));
    let refresh!: Promise<void>;
    act(() => { refresh = client.refetchQueries({ queryKey: householdPreferencesKey, exact: true }); });
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(2));
    await act(async () => { put.resolve(preferences(on)); });
    expect(await availableSwitch()).toBeChecked();
    expect(progressInvalidated()).toBe(true);

    const staleReply = preferences(initial);
    const decode = vi.spyOn(staleReply, "json");
    await act(async () => { stale.resolve(staleReply); await refresh; });
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    await act(async () => { await decode.mock.results[0].value; });
    expect(await availableSwitch()).toBeChecked();
    expect(client.getQueryData(householdPreferencesKey)).toEqual({ ...initial, autoRolloverBudget: true });
    await act(async () => { await client.refetchQueries({ queryKey: householdPreferencesKey, exact: true }); });
    expect(await availableSwitch()).not.toBeChecked();
    expect(writes).toHaveLength(1);
  });
});

describe("household budget rollover reads", () => {
  it("waits through a cold offline read, then saves only after the owner changes the confirmed value", async () => {
    const first = Promise.withResolvers<Response>();
    onlineManager.setOnline(false);
    const { preferenceReads, writes, saved } = mount([first.promise]);
    saved.mockReturnValueOnce(preferences({ autoRolloverBudget: false }));

    expect(await screen.findByText(waiting)).toHaveAttribute("role", "status");
    expect(client.getQueryState(householdPreferencesKey)?.fetchStatus).toBe("paused");
    expect(preferenceReads).not.toHaveBeenCalled();
    expectWithheld();

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(loading)).toHaveAttribute("role", "status");
    expectWithheld();
    await act(async () => { first.resolve(preferences({ autoRolloverBudget: true })); });

    const toggle = await rolloverSwitch();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();
    expect(writes).toEqual([]);
    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(writes).toEqual([{ url: preferencesUrl, method: "PUT", body: JSON.stringify({ autoRolloverBudget: false }) }]);
    expect(client.getQueryData(householdPreferencesKey)).toEqual({ autoRolloverBudget: false });
  });

  it.each([
    { name: "a failed GET", first: () => new Response(null, { status: 503 }) },
    { name: "a missing preferences value", first: () => success({}) },
    { name: "a missing rollover field", first: () => preferences({}) },
    { name: "a non-boolean rollover field", first: () => preferences({ autoRolloverBudget: "false" }) },
  ])("offers a preferences GET retry after $name without exposing Off", async ({ first }) => {
    const reply = Promise.withResolvers<Response>();
    const { getPaths, preferenceReads, writes } = mount([first(), reply.promise]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Budget rollover could not be loaded.");
    expectWithheld();

    const readsBeforeRetry = getPaths.length;
    fireEvent.click(screen.getByRole("button", { name: retryName }));
    expect(await screen.findByText(loading)).toHaveAttribute("role", "status");
    expect(preferenceReads).toHaveBeenCalledTimes(2);
    expect(getPaths.slice(readsBeforeRetry)).toEqual([preferencesUrl]);
    expectWithheld();
    await act(async () => { reply.resolve(preferences({ autoRolloverBudget: true })); });
    const toggle = await rolloverSwitch();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it("blocks an idle offline click and a paused cached refresh without replaying a write", async () => {
    const refresh = Promise.withResolvers<Response>();
    const { preferenceReads, writes } = mount([
      preferences({ autoRolloverBudget: true }), refresh.promise, preferences({ autoRolloverBudget: false }),
    ]);
    const original = await rolloverSwitch();
    await waitFor(() => expect(original).toBeEnabled());
    expect(original).toBeChecked();

    act(() => {
      onlineManager.setOnline(false);
      original.click();
    });
    expect(screen.getByText(offline)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("switch", { name: switchName })).not.toBeInTheDocument();
    expect(client.getQueryState(householdPreferencesKey)?.fetchStatus).toBe("idle");
    expect(client.getMutationCache().getAll()).toEqual([]);
    await act(async () => { onlineManager.setOnline(true); });
    const reconnected = await rolloverSwitch();
    expect(reconnected).toBeEnabled();
    expect(reconnected).toBeChecked();
    expect(preferenceReads).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);

    act(() => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey: householdPreferencesKey });
      reconnected.click();
    });
    expect(await screen.findByText(waiting)).toHaveAttribute("role", "status");
    expect(client.getQueryState(householdPreferencesKey)?.status).toBe("success");
    expectWithheld();
    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(preferenceReads).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(loading)).toHaveAttribute("role", "status");
    expectWithheld();
    await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Budget rollover could not be loaded.");
    expect(client.getQueryData(householdPreferencesKey)).toEqual({ autoRolloverBudget: true });
    expectWithheld();

    fireEvent.click(screen.getByRole("button", { name: retryName }));
    const recovered = await rolloverSwitch();
    expect(recovered).toBeEnabled();
    expect(recovered).not.toBeChecked();
    expect(preferenceReads).toHaveBeenCalledTimes(3);
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(writes).toEqual([]);
  });

  it.each([
    { name: "no preference row", value: null },
    { name: "a nullable rollover flag", value: { autoRolloverBudget: null } },
  ])("shows a confirmed Off switch to an admin for $name", async ({ value }) => {
    const { writes } = mount([preferences(value)], "admin");
    const toggle = await rolloverSwitch();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(writes).toEqual([]);
  });

  it("gives a viewer the confirmed value without mutation access", async () => {
    const { writes } = mount([preferences({ autoRolloverBudget: true })], "view_only");
    const toggle = await rolloverSwitch();
    await waitFor(() => expect(client.getQueryData(["householdMembers"])).toEqual([
      { userId: "actor", role: "view_only", name: "Actor", joinedAt: null },
    ]));
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(writes).toEqual([]);
  });
});
