/** @vitest-environment jsdom */
import { Suspense, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { Router as LocationRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router as ProductionRouter } from "@/App";
import { SessionProvider } from "@/contexts/SessionContext";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearCsrfToken, type Account } from "@/lib/api";
import { retireOperationLifetime } from "@/lib/operation-lifetime";
import { DATA_STALE_TIME_MS } from "@/lib/queryClient";

// The registered route, account hooks, menu, editor and API client are real. Every result crosses fetch.
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/pages/Accounts", () => ({ default: () => <p>Account list</p> }));
vi.mock("@/components/accounts/ImportTransactionsModal", () => ({ ImportTransactionsModal: () => null }));
vi.mock("@/components/accounts/ImportBalanceHistoryModal", () => ({ ImportBalanceHistoryModal: () => null }));
vi.mock("recharts", () => ({ ResponsiveContainer: () => null, AreaChart: () => null, Area: () => null,
  XAxis: () => null, YAxis: () => null, Tooltip: () => null }));

const ids = { subject: "11111111-1111-4111-8111-111111111111", household: "22222222-2222-4222-8222-222222222222",
  account: "33333333-3333-4333-8333-333333333333" };
const accountPath = `/api/accounts/${ids.account}`;
// The server sends microseconds, and must get the same text back.
const version = (minute: number) => `2026-12-02T10:0${minute}:00.123456Z`;
type Write = { method: string; path: string; body: Record<string, unknown> };
let account: Account, deleted: boolean, writes: Write[], reads: number;
let settingsReply: (() => Response | Promise<Response>) | undefined, readReply: (() => Response) | undefined;

const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "content-type": "application/json" } });
const refusal = (status: number, code: string) => new Response(JSON.stringify({ success: false, error: { code, message: "internal detail" } }),
  { status, headers: { "content-type": "application/json" } });
const editor = () => screen.getByRole("dialog", { name: "Edit Account" });
const nameField = () => within(editor()).getByLabelText("Account Name");
const button = (name: string) => within(editor()).getByRole("button", { name });
const cancelDialog = () => within(editor()).getAllByRole("button", { name: "Cancel" }).at(-1)!;

async function mount() {
  const location = memoryLocation({ path: `/accounts/${ids.account}`, record: true });
  const user = userEvent.setup();
  render(<LocationRouter hook={location.hook} searchHook={location.searchHook}>
    <TooltipProvider><SessionProvider><SessionBoundary>
      <Suspense fallback={<p>Loading</p>}><ProductionRouter /></Suspense>
    </SessionBoundary></SessionProvider></TooltipProvider>
  </LocationRouter>);
  const open = async () => {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit account" }));
    await screen.findByRole("dialog", { name: "Edit Account" });
  };
  const rename = async (name: string) => { await user.clear(nameField()); await user.type(nameField(), name); };
  await open();
  return { user, open, rename, location };
}
const closed = () => waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Account" })).not.toBeInTheDocument());

beforeEach(() => {
  clearCsrfToken(); retireOperationLifetime(); onlineManager.setOnline(true);
  writes = []; reads = 0; deleted = false; settingsReply = undefined; readReply = undefined;
  account = { id: ids.account, householdId: ids.household, ownerUserId: ids.subject, name: "Travel float", type: "checking",
    balance: "250.00", initialBalance: "250.00", currency: "ZMW", institution: "Old Bank", isAsset: true, isPrivate: false, isHidden: false,
    isArchived: false, displayOrder: 0, createdAt: version(0), updatedAt: version(0) };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname, method = (init?.method || "GET").toUpperCase();
    if (path === "/api/auth/session") return json({ state: "ready", subject: { id: ids.subject, email: "synthetic@example.invalid", displayName: "Synthetic" },
      household: { id: ids.household, role: "owner" } });
    if (path === "/api/csrf-token") return new Response(JSON.stringify({ csrfToken: "synthetic-edit-csrf" }), { status: 200 });
    if (path === "/api/settings/display") return json({ settings: { userId: ids.subject, currency: "ZMW", theme: "light", timezone: "Africa/Lusaka",
      numberFormat: "US", dateFormat: "MM/DD/YYYY", firstDayOfWeek: "Sunday", viewMode: "comfortable" } });
    if (path === `${accountPath}/balance-history`) return json([]);
    if (path === "/api/transactions") return new Response(JSON.stringify({ success: true, data: [],
      pagination: { limit: 50, offset: 0, count: 0, totalCount: 0, total: 0, page: 1, pageSize: 0, hasNext: false, hasPrev: false } }), { status: 200 });
    if (path === accountPath && method === "GET") { reads += 1; if (readReply) return readReply(); return deleted ? refusal(404, "NOT_FOUND") : json(account); }
    if (path.startsWith(accountPath) && method !== "GET") {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      writes.push({ method, path: path.slice(accountPath.length), body });
      if (method === "DELETE") { deleted = true; return json({ message: "Account deleted successfully" }); }
      if (path.endsWith("/settings")) {
        if (settingsReply) return settingsReply();
        account = { ...account, ...body, updatedAt: version(5) };
        return json(account);
      }
      const { updatedAt, ...changes } = body;
      if (updatedAt !== account.updatedAt) return refusal(409, "CONFLICT");
      account = { ...account, ...changes, updatedAt: version(3) };
      return json(account);
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
});
afterEach(() => { cleanup(); focusManager.setFocused(undefined); retireOperationLifetime(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("drops abandoned edits and an unconfirmed delete when it is cancelled", async () => {
  const { user, open, rename } = await mount();
  await rename("Abandoned name");
  await user.click(button("Delete account"));
  expect(button("Confirm Delete")).toBeVisible();
  await user.click(cancelDialog());
  await closed();

  await open();
  expect(nameField()).toHaveValue("Travel float");
  expect(within(editor()).queryByRole("button", { name: "Confirm Delete" })).not.toBeInTheDocument();
  expect(writes).toEqual([]);
});

it("clears an institution, sending only what changed", async () => {
  const { user } = await mount();
  await user.clear(within(editor()).getByLabelText("Institution"));
  await user.click(button("Save Changes"));
  await closed();
  expect(writes).toEqual([{ method: "PUT", path: "", body: { institution: "", updatedAt: version(0) } }]);
  expect(await screen.findByText("Manual")).toBeVisible();
});

it("keeps what is typed through a background refresh, and refuses to overwrite the newer account", async () => {
  const { user, rename } = await mount();
  await rename("My late name");
  account = { ...account, name: "Shared travel", updatedAt: version(1) };
  const before = reads;
  // Focus only re-reads an account that is no longer fresh.
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + DATA_STALE_TIME_MS + 1);
  act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
  // The page behind the window already shows the newer account, before anything is saved.
  await waitFor(() => expect(reads).toBe(before + 1));
  expect((await screen.findAllByText("Shared travel")).length).toBeGreaterThan(0);
  expect(nameField()).toHaveValue("My late name");
  expect(writes).toEqual([]);
  await user.click(button("Save Changes"));

  const alert = await within(editor()).findByRole("alert");
  expect(alert).toHaveTextContent("This account changed elsewhere, so your edits were not saved.");
  expect(alert).not.toHaveTextContent("internal detail");
  expect(nameField()).toHaveValue("My late name");
  expect(account.name).toBe("Shared travel");

  // A failed reload keeps the window, the typing and the way to try again.
  readReply = () => refusal(503, "UNAVAILABLE");
  await user.click(button("Load latest details"));
  await waitFor(() => expect(within(editor()).getByRole("alert")).toHaveTextContent("Something went wrong on our side."));
  expect(nameField()).toHaveValue("My late name");
  readReply = undefined;
  await user.click(button("Load latest details"));
  await waitFor(() => expect(nameField()).toHaveValue("Shared travel"));
  expect(within(editor()).queryByRole("alert")).not.toBeInTheDocument();
  await rename("Agreed name");
  await user.click(button("Save Changes"));
  await closed();
  expect(writes.map(({ body }) => body)).toEqual([
    { name: "My late name", updatedAt: version(0) }, { name: "Agreed name", updatedAt: version(1) }]);
});

it("retries only the visibility choice when the details were already saved", async () => {
  const { user, rename } = await mount();
  await rename("Travel savings");
  await user.click(within(editor()).getByRole("switch", { name: "Exclude from net worth" }));
  settingsReply = () => refusal(500, "INTERNAL_ERROR");
  await user.click(button("Save Changes"));
  await within(editor()).findByRole("alert");
  expect(within(editor()).getByRole("switch", { name: "Exclude from net worth" })).toBeChecked();

  settingsReply = undefined;
  await user.click(button("Save Changes"));
  await closed();
  expect(writes).toEqual([
    { method: "PUT", path: "", body: { name: "Travel savings", updatedAt: version(0) } },
    { method: "PATCH", path: "/settings", body: { excludeFromNetWorth: true } },
    { method: "PATCH", path: "/settings", body: { excludeFromNetWorth: true } }]);
});

it("saves a property value once when the visibility choice after it fails", async () => {
  account = { ...account, type: "real_estate", estimatedValue: "40.00" };
  const { user } = await mount();
  const value = within(editor()).getByLabelText("Estimated Value");
  await user.clear(value);
  await user.type(value, "55");
  await user.click(within(editor()).getByRole("switch", { name: "Hide account" }));
  settingsReply = () => refusal(500, "INTERNAL_ERROR");
  await user.click(button("Save Changes"));
  await within(editor()).findByRole("alert");

  // While the retry is on its way nothing can be typed that its success would throw away.
  let answer!: (response: Response) => void;
  settingsReply = () => new Promise<Response>((resolve) => { answer = resolve; });
  await user.click(button("Save Changes"));
  await waitFor(() => expect(writes).toHaveLength(3));
  expect(nameField()).toBeDisabled();
  expect(value).toBeDisabled();
  expect(within(editor()).getByRole("combobox", { name: "Account Type" })).toBeDisabled();
  await act(async () => answer(json({ ...account, isHidden: true })));
  await closed();
  expect(writes).toEqual([
    { method: "PUT", path: "", body: { estimatedValue: "55.00", updatedAt: version(0) } },
    { method: "PATCH", path: "/settings", body: { isHidden: true } },
    { method: "PATCH", path: "/settings", body: { isHidden: true } }]);
});

it("stops showing an account this member can no longer read", async () => {
  const { user, rename } = await mount();
  await rename("My late name");
  account = { ...account, updatedAt: version(1) };
  await user.click(button("Save Changes"));
  await within(editor()).findByRole("alert");
  readReply = () => refusal(404, "NOT_FOUND");
  await user.click(button("Load latest details"));
  expect(await screen.findByText("Failed to load account")).toBeVisible();
  expect(screen.queryByText("Travel float")).not.toBeInTheDocument();
});

it("leaves a deleted account's page for the account list without reading it again", async () => {
  const { user, location } = await mount();
  await user.click(button("Delete account"));
  const before = reads;
  await user.click(button("Confirm Delete"));
  expect(await screen.findByText("Account list")).toBeVisible();
  expect(location.history?.at(-1)).toBe("/accounts");
  expect(location.history).not.toContain(`/accounts/${ids.account}`);
  expect(reads).toBe(before);
  expect(writes).toEqual([{ method: "DELETE", path: "", body: {} }]);
});
