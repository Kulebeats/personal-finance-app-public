import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportsSpendingBreakdownResponse, ReportsSpendingTrendResponse } from "@shared/reports";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { reportKeys } from "@/hooks/use-reports";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import Reports from "@/pages/Reports";

vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/reports/AnnualDashboard", () => ({ default: () => null }));
vi.mock("@/components/reports/WidgetGalleryModal", () => ({ WidgetGalleryModal: () => null }));
vi.mock("@/components/reports/WidgetOnboardingModal", () => ({ WidgetOnboardingModal: () => null }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useWidgetOnboarding: () => ({ hasCompletedSetup: true, isLoading: false }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
vi.mock("@/features/reports/components/MerchantsSection/components/MerchantsChartsRow", () => ({ MerchantsChartsRow: () => null }));
vi.mock("@/features/reports/components/MerchantsSection/components/MerchantTrendChart", () => ({ MerchantTrendChart: () => null }));

const origin = { subject: "11111111-1111-4111-8111-111111111111", household: "22222222-2222-4222-8222-222222222222" };
const juniperId = "33333333-3333-4333-8333-333333333333";
const mangoId = "44444444-4444-4444-8444-444444444444";
const exportId = "55555555-5555-4555-8555-555555555555";
const from = "2026-11-01", to = "2026-11-30", timezone = "Africa/Lusaka";
const params = { from, to, timezone, groupBy: "merchant", limit: 25 } as const;
const key = reportKeys.spendingBreakdown(params);
const breakdownPath = "/api/reports/spending/breakdown";
const exportPath = "/api/reports/exports";
const downloadPath = `${exportPath}/${exportId}?download=true`;
const internalDiagnostic = "Private household merchant amounts from the report service";
const empty = /no merchant spending for this period/i;
const money = (amount: string) => ({ amount, currency: "ZMW" });
const json = (data: unknown) => Response.json({ success: true, data });
const refusal = (status: number) => Response.json({ success: false, error: {
  code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: internalDiagnostic,
} }, { status });

const noMerchants: ReportsSpendingBreakdownResponse = {
  range: { from, to, baseCurrency: "ZMW" }, groupBy: "merchant", total: money("0.00"), items: [],
};
const withMerchant = (id: string, label: string, amount: string): ReportsSpendingBreakdownResponse => ({
  ...noMerchants, total: money(amount), items: [{ id, entityId: id, entityType: "merchant", label, value: money(amount), percent: 100 }],
});
const warm = withMerchant(juniperId, "Juniper Cafe", "842.50");
const fresh = withMerchant(mangoId, "Mango Cafe", "36.25");
const trend: ReportsSpendingTrendResponse = {
  range: { ...noMerchants.range, interval: "month" }, compare: "none", totals: { current: money("0.00") }, series: [],
};

let client: QueryClient | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-18T12:00:00Z"));
  setHouseholdCalendarTimeZone(timezone);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(origin));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  clearCsrfToken();
  setHouseholdCalendarTimeZone(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type HttpCall = { url: URL; method: string; init?: RequestInit };
type Read = () => Response | Promise<Response>;
async function show(primary: Read) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  const read = vi.fn(primary);
  const calls: HttpCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const path = url.pathname + url.search;
    calls.push({ url, method, init });
    if (method === "GET" && url.pathname === breakdownPath) {
      if (url.searchParams.get("groupBy") === "merchant") return read();
      if (url.searchParams.get("groupBy") === "merchantCategory") return json({ ...noMerchants, groupBy: "merchantCategory" });
    }
    if (method === "GET" && url.pathname === "/api/reports/spending/trend") return json(trend);
    if (method === "GET" && path === "/api/merchants") return json({ merchants: [
      { id: juniperId, name: "Juniper Cafe", category: "Dining" }, { id: mangoId, name: "Mango Cafe", category: "Dining" },
    ] });
    if (method === "GET" && path === `${exportPath}?limit=25`) return json({ exports: [] });
    if (method === "GET" && path === "/api/csrf-token") return Response.json({ csrfToken: "fixture-csrf" });
    if (method === "POST" && path === exportPath) return json({ id: exportId });
    if (method === "GET" && path === downloadPath) return new Response("", { headers: {
      "content-type": "text/csv", "content-disposition": 'attachment; filename="empty-merchants.csv"',
    } });
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:http://localhost/merchant-fixture";
    static revokeObjectURL = () => {};
  });
  const savedFile = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const user = userEvent.setup();
  render(<QueryClientProvider client={queryClient}><Router><Reports /></Router></QueryClientProvider>);
  await user.click(screen.getByRole("button", { name: "Merchants report tab" }));
  async function exportMenu() {
    await user.click(screen.getByRole("button", { name: "Export report options" }));
    return screen.findByRole("menuitem", { name: "Export Current View" });
  }
  async function expectExportBlocked() {
    expect(await exportMenu()).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    expect(calls.some(call => call.method === "POST")).toBe(false);
  }
  return { user, queryClient, calls, read, exportMenu, expectExportBlocked, savedFile };
}

function expectSigned(call: HttpCall) {
  const headers = new Headers(call.init?.headers);
  expect(call.init?.credentials).toBe("include");
  expect(headers.get("x-capital-subject")).toBe(origin.subject);
  expect(headers.get("x-capital-household")).toBe(origin.household);
}

function expectOnlyPrimaryRetry(calls: HttpCall[]) {
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call.method).toBe("GET");
  expect(call.url.pathname).toBe(breakdownPath);
  expect(Object.fromEntries(call.url.searchParams)).toEqual({ ...params, limit: "25" });
  expectSigned(call);
}

function expectWithheld() {
  expect(screen.queryByText(empty)).not.toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Merchant" })).not.toBeInTheDocument();
  expect(screen.queryByText("Juniper Cafe")).not.toBeInTheDocument();
  expect(screen.queryByText(/842\.50/)).not.toBeInTheDocument();
  expect(screen.queryByText("100.0%")).not.toBeInTheDocument();
}

async function expectReadError() {
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/merchant/i);
  expect(alert).not.toHaveTextContent(internalDiagnostic);
  expectWithheld();
}

const retryButton = () => screen.findByRole("button", { name: /retry|try again/i });
const merchantRow = warm.items[0];
const overLimit = Array.from({ length: params.limit + 1 }, (_, index) => {
  const id = `77777777-7777-4777-8777-${String(index).padStart(12, "0")}`;
  return { ...merchantRow, id, entityId: id, label: `Fixture merchant ${index + 1}`, value: money("1.00"), percent: 100 / 26 };
});

it.each([
  { name: "failed", reply: () => refusal(503) },
  { name: "malformed", reply: () => json({ ...noMerchants, items: { unexpected: true } }) },
  { name: "empty with positive spend", reply: () => json({ ...noMerchants, total: money("12.00") }) },
  { name: "empty with a net refund", reply: () => json({ ...noMerchants, total: money("-12.00") }) },
  { name: "non-UUID merchant", reply: () => json({ ...warm, items: [
    { ...merchantRow, id: "invalid-merchant", entityId: "invalid-merchant" },
  ] }) },
  { name: "unexpected Other bucket", reply: () => json({ ...warm, items: [merchantRow,
    { ...merchantRow, id: "other", entityId: "other", label: "Other", value: money("-1.00") },
  ] }) },
  { name: "duplicate merchant", reply: () => json({ ...warm, items: [merchantRow, { ...merchantRow, label: "Duplicate merchant" }] }) },
  { name: "conflicting entity ID", reply: () => json({ ...warm, items: [{ ...merchantRow, entityId: mangoId }] }) },
  { name: "non-merchant entity type", reply: () => json({ ...warm, items: [{ ...merchantRow, entityType: "category" }] }) },
  { name: "over-limit", reply: () => json({ ...warm, total: money("26.00"), items: overLimit }) },
])("recovers a $name first read into a genuinely empty, exportable merchant report", async ({ reply }) => {
  const view = await show(reply);
  await expectReadError();
  await view.expectExportBlocked();
  const response = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(response.promise);
  const beforeRetry = view.calls.length;
  try {
    await view.user.click(await retryButton());
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(2));
    expectWithheld();
    await view.expectExportBlocked();
    expectOnlyPrimaryRetry(view.calls.slice(beforeRetry));
  } finally {
    await act(async () => { response.resolve(json(noMerchants)); });
  }
  expect(await screen.findByText(empty)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expectOnlyPrimaryRetry(view.calls.slice(beforeRetry));

  const action = await view.exportMenu();
  expect(action).not.toHaveAttribute("aria-disabled");
  await view.user.click(action);
  await waitFor(() => expect(view.savedFile).toHaveBeenCalledTimes(1));
  const posts = view.calls.filter(call => call.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0].url.pathname).toBe(exportPath);
  expectSigned(posts[0]);
  expect(new Headers(posts[0].init?.headers).get("x-csrf-token")).toBe("fixture-csrf");
  expect(JSON.parse(posts[0].init?.body as string)).toEqual({
    reportType: "spending", format: "csv", startDate: from, endDate: to, groupBy: "merchant", limit: "25", merchantViewIds: [],
  });
  const downloads = view.calls.filter(call => call.url.pathname + call.url.search === downloadPath);
  expect(downloads).toHaveLength(1);
  expectSigned(downloads[0]);
});

it("keeps sparse merchant rows, a blank name, No merchant and a larger reported total usable", async () => {
  const view = await show(() => json({ ...warm, total: money("1000.00"), items: [
    { id: juniperId, label: "Juniper Cafe", value: money("842.50"), percent: 84.25 },
    { id: mangoId, label: " ", value: money("12.25"), percent: 1.23 },
    { id: "no-merchant", label: "No merchant", value: money("7.50"), percent: 0.75 },
  ] }));
  expect(await screen.findByRole("row", { name: /Juniper Cafe/ })).toHaveTextContent(/842\.50/);
  expect(screen.getByRole("row", { name: /No merchant/ })).toHaveTextContent(/7\.50/);
  expect(screen.getByRole("row", { name: /12\.25/ })).toBeInTheDocument();
  expect(screen.getByText("Total spend").parentElement).toHaveTextContent(/1,000\.00/);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await waitFor(() => expect(view.calls.filter(call => call.url.pathname === "/api/reports/spending/trend")
    .map(call => call.url.searchParams.get("merchantId"))).toEqual([juniperId]));

  const action = await view.exportMenu();
  expect(action).not.toHaveAttribute("aria-disabled");
  await view.user.click(action);
  await waitFor(() => expect(view.savedFile).toHaveBeenCalledTimes(1));
  const posted = view.calls.find(call => call.method === "POST");
  expect(JSON.parse(posted?.init?.body as string)).toMatchObject({ merchantViewIds: [juniperId, mangoId, "no-merchant"] });
});

it("withdraws cached merchant amounts and export after refusal until the retry succeeds", async () => {
  const view = await show(() => json(warm));
  const oldRow = await screen.findByRole("row", { name: /Juniper Cafe/ });
  expect(within(oldRow).getByText(/842\.50/)).toBeVisible();
  expect(await screen.findByText("Top merchant")).toBeVisible();
  await view.user.type(screen.getByRole("textbox", { name: "Filter merchants" }), "Cafe");
  // Leave the box first: opening a Radix menu over a focused, edited controlled input updates it outside act.
  await view.user.tab();

  const refreshing = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(refreshing.promise);
  try {
    await act(async () => { void view.queryClient.invalidateQueries({ queryKey: key, exact: true }); });
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("row", { name: /Juniper Cafe/ })).toBeVisible();
    const duringRefresh = await view.exportMenu();
    expect(duringRefresh).not.toHaveAttribute("aria-disabled");
    await view.user.keyboard("{Escape}");
  } finally {
    await act(async () => { refreshing.resolve(refusal(403)); });
  }
  await expectReadError();
  await view.expectExportBlocked();

  const response = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(response.promise);
  const beforeRetry = view.calls.length;
  try {
    await view.user.click(await retryButton());
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(3));
    expectWithheld();
    await view.expectExportBlocked();
    expectOnlyPrimaryRetry(view.calls.slice(beforeRetry));
  } finally {
    await act(async () => { response.resolve(json(fresh)); });
  }
  const newRow = await screen.findByRole("row", { name: /Mango Cafe/ });
  expect(within(newRow).getByText(/36\.25/)).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Filter merchants" })).toHaveValue("Cafe");
  expect(screen.queryByText("Juniper Cafe")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(await view.exportMenu()).not.toHaveAttribute("aria-disabled");
  await view.user.keyboard("{Escape}");
  expect(view.calls.every(call => call.method === "GET")).toBe(true);
});

it("keeps an open filter open when merchant spending finishes loading", async () => {
  const reply = Promise.withResolvers<Response>();
  const { user } = await show(() => reply.promise);
  expect(screen.getByRole("status")).toHaveTextContent("Loading merchant spending");
  screen.getByRole("combobox", { name: "Date range" }).focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("option", { name: "Custom range" })).toBeVisible();

  await act(async () => { reply.resolve(json(warm)); });
  expect(await screen.findByRole("columnheader", { name: "Merchant", hidden: true })).toBeInTheDocument();

  await user.click(screen.getByRole("option", { name: "Custom range" }));
  expect(await screen.findByLabelText("From date")).toBeVisible();
});
