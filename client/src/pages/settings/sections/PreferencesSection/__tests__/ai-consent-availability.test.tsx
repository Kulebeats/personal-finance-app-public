import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { personalPreferences, personalUserId } from "@/hooks/__tests__/personal-preferences-fixture";
import PreferencesSection from "..";

const consentKey = ["aiConsent"] as const;
const consent = { consentGiven: true, consentDate: "2026-07-17T10:00:00.000Z", consentVersion: "v2.0", currentVersion: "v2.0", needsReconsent: false };
const householdMember = { userId: personalUserId, name: "Synthetic member", joinedAt: null };
const switchAI = () => screen.queryByRole("switch", { name: "Enable AI features" });
const personalSwitch = () => screen.getByRole("switch", { name: "Remember last used account" });
let client: QueryClient;
let previousOnline: boolean;

function mount(role: "owner" | "member", getConsent: () => Response | Promise<Response>,
  reads: Record<string, () => Response> = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(["userPreferences"], personalPreferences());
  client.setQueryData(["profile"], { id: personalUserId });
  client.setQueryData(["householdMembers"], [{ ...householdMember, role }]);
  const writes: string[] = [];
  const consentRead = vi.fn(getConsent);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if ((init?.method ?? "GET") !== "GET") writes.push(path);
    if (path === "/api/ai/consent" && (init?.method ?? "GET") === "GET") return consentRead();
    if (reads[path] && (init?.method ?? "GET") === "GET") return reads[path]();
    throw new Error(`Unexpected request in consent availability test: ${path}`);
  }));
  render(<QueryClientProvider client={client}><PreferencesSection /></QueryClientProvider>);
  return { writes, consentRead };
}

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
});
afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(previousOnline);
  vi.unstubAllGlobals();
});

it("shows a confirmed member the consent status without an admin switch", async () => {
  const { writes } = mount("member", () => Response.json(consent));
  expect(await screen.findByText("AI consent is enabled for this household.")).toBeVisible();
  expect(switchAI()).not.toBeInTheDocument();
  expect(personalSwitch()).toBeEnabled();
  expect(writes).toEqual([]);
});

it("withholds a cached grant after a failed refresh and retries only the consent read", async () => {
  const read = vi.fn(() => Response.json(consent));
  read.mockImplementationOnce(() => Response.json(consent))
    .mockImplementationOnce(() => Response.json({ success: false }, { status: 503 }));
  const { writes, consentRead } = mount("owner", read);
  expect(await screen.findByRole("switch", { name: "Enable AI features" })).toBeChecked();
  await act(async () => { await client.refetchQueries({ queryKey: consentKey }); });

  const retry = await screen.findByRole("button", { name: "Retry loading AI consent" });
  expect(client.getQueryData(consentKey)).toEqual(consent);
  expect(switchAI()).not.toBeInTheDocument();
  fireEvent.click(personalSwitch());
  expect(screen.getByRole("button", { name: "Save Preferences" })).toBeEnabled();
  fireEvent.click(retry);
  expect(await screen.findByRole("switch", { name: "Enable AI features" })).toBeChecked();
  expect(screen.getByRole("button", { name: "Save Preferences" })).toBeEnabled();
  expect(consentRead).toHaveBeenCalledTimes(3);
  expect(writes).toEqual([]);
});

it("keeps personal preferences usable while the consent read is paused and resuming", async () => {
  onlineManager.setOnline(false);
  const resumed = Promise.withResolvers<Response>();
  const { writes, consentRead } = mount("owner", () => resumed.promise);
  expect(screen.getByRole("heading", { name: "Preferences" })).toBeVisible();
  expect(personalSwitch()).toBeEnabled();
  expect(switchAI()).not.toBeInTheDocument();
  expect(consentRead).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Retry loading AI consent" })).not.toBeInTheDocument();

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(consentRead).toHaveBeenCalledOnce());
  expect(switchAI()).not.toBeInTheDocument();
  await act(async () => resumed.resolve(Response.json(consent)));
  expect(await screen.findByRole("switch", { name: "Enable AI features" })).toBeChecked();
  expect(writes).toEqual([]);
});

it.each([
  { key: ["profile"], path: "/api/settings/profile", retryName: "Retry loading your profile", status: 503,
    recovered: { profile: { id: personalUserId } }, restoresOwner: true },
  { key: ["householdMembers"], path: "/api/household/members", retryName: "Retry loading household members", status: 404,
    recovered: { members: [{ ...householdMember, role: "member" }] }, restoresOwner: false },
])("retries $path without treating withheld permissions as an accepted role", async ({ key, path, retryName, status, recovered, restoresOwner }) => {
  const read = vi.fn(() => Response.json({ success: true, data: recovered }))
    .mockImplementationOnce(() => Response.json({ success: false, error: { message: "Unavailable" } }, { status }));
  const { writes, consentRead } = mount("owner", () => Response.json(consent), { [path]: read });
  expect(await screen.findByRole("switch", { name: "Enable AI features" })).toBeChecked();

  await act(async () => { await client.refetchQueries({ queryKey: key }); });
  const retry = await screen.findByRole("button", { name: retryName });
  expect(switchAI()).not.toBeInTheDocument();
  expect(screen.queryByText("AI consent is enabled for this household.")).not.toBeInTheDocument();
  expect(personalSwitch()).toBeEnabled();
  fireEvent.click(retry);

  if (restoresOwner) expect(await screen.findByRole("switch", { name: "Enable AI features" })).toBeChecked();
  else expect(await screen.findByText("AI consent is enabled for this household.")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
  expect(consentRead).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});
