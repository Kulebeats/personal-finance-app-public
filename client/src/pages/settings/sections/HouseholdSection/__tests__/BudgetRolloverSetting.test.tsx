import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HouseholdRole } from "@shared/household-members";
import { householdPreferencesKey } from "@/hooks/useHouseholdPreferences";
import { clearCsrfToken } from "@/lib/api";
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

let client: QueryClient;
let wasOnline: boolean;

function mount(replies: Array<Response | Promise<Response>>, role: HouseholdRole = "owner") {
  const preferenceReads = vi.fn(async () => {
    const response = replies.shift();
    if (!response) throw new Error("Unexpected preference GET");
    return response;
  });
  const getPaths: string[] = [];
  const writes: Array<{ url: string; method: string; body: BodyInit | null | undefined }> = [];
  const saved = vi.fn((): Response => { throw new Error("Unexpected preference PUT"); });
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
    if (url === "/api/settings/profile") return success({ profile: { id: "actor" } });
    if (url === "/api/household/members") return success({ members: [{ userId: "actor", role, name: "Actor", joinedAt: null }] });
    if (url === "/api/csrf-token") return Response.json({ csrfToken: "rollover-test-csrf" });
    throw new Error(`Unexpected GET ${url}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  render(<QueryClientProvider client={client}><BudgetRolloverSetting /></QueryClientProvider>);
  return { getPaths, preferenceReads, writes, saved };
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
});

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(wasOnline);
  vi.unstubAllGlobals();
  clearCsrfToken();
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
