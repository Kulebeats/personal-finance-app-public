import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportsExportItem } from "@shared/reports";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { reportKeys } from "@/hooks/use-reports";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import Reports from "@/pages/Reports";

vi.mock("wouter", async original => ({ ...(await original<typeof import("wouter")>()), useSearch: () => "year=2026" }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/reports/AnnualDashboard", () => ({ default: () => <p>Annual report content</p> }));
vi.mock("@/components/reports/WidgetGalleryModal", () => ({ WidgetGalleryModal: () => null }));
vi.mock("@/components/reports/WidgetOnboardingModal", () => ({ WidgetOnboardingModal: () => null }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useWidgetOnboarding: () => ({ hasCompletedSetup: true, isLoading: false }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
vi.mock("@/features/reports/hooks/useMerchantFilters", () => ({ useMerchantFilters: () => ({}) }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", async original => ({ ...(await original<typeof import("@/hooks/use-toast")>()), toast }));

const subject = "11111111-1111-4111-8111-111111111111";
const household = "22222222-2222-4222-8222-222222222222";
const key = reportKeys.exports({ limit: 25 });
const neighborKey = reportKeys.exports({ limit: 10 });
const path = "/api/reports/exports";
const listPath = `${path}?limit=25`;
const detailPath = (id: string) => `${path}/${id}?download=true`;
const internalDiagnostic = "Private fixture export diagnostic";
const json = (data: unknown) => Response.json({ success: true, data });
const refused = (status = 403) => Response.json({
  success: false, error: { code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: internalDiagnostic },
}, { status });
function item(suffix: number, exportType: string, status: string, recordCount: number | null): ReportsExportItem {
  const id = `33333333-3333-4333-8333-${String(suffix).padStart(12, "0")}`;
  return { id, userId: subject, householdId: household, status, recordCount, exportType, fileFormat: "csv",
    fileUrl: status === "completed" ? detailPath(id) : null, dateRangeStart: "2026-01-01", dateRangeEnd: "2026-12-31",
    createdAt: "2026-11-18T12:00:00Z" };
}
const old = item(1, "spending", "completed", 41);
const completed = item(2, "cashflow", "completed", 17);
const pending = item(3, "budget", "pending", null);
const failed = item(4, "networth", "failed", null);
const list = (...exports: ReportsExportItem[]) => json({ exports });
const empty = /no exports yet/i;

let previousOnline: boolean;
let mountedClient: QueryClient | undefined;
let operation: ReturnType<typeof createOperationLifetime> | undefined;

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
});
afterEach(() => {
  cleanup();
  if (operation) retireOperationLifetime(operation);
  mountedClient?.clear();
  operation = undefined;
  mountedClient = undefined;
  onlineManager.setOnline(previousOnline);
  clearCsrfToken();
  toast.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Reply = () => Response | Promise<Response>;
function mount(initialRead: Reply = () => list()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  mountedClient = client;
  const signed = createOperationLifetime({ subject, household });
  activateOperationLifetime(signed);
  operation = signed;
  const read = vi.fn(initialRead);
  const create = vi.fn<Reply>(() => json(completed));
  const download = vi.fn(() => new Response("period,amount\n2026,17.00\n", { headers: {
    "content-type": "text/csv", "content-disposition": 'attachment; filename="fixture-export.csv"',
  } }));
  const requests: { route: string; method: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const route = url.pathname + url.search;
    const method = init?.method ?? "GET";
    requests.push({ route, method, init });
    if (route === listPath && method === "GET") return read();
    if (route === path && method === "POST") return create();
    if (route === "/api/csrf-token" && method === "GET") return Response.json({ csrfToken: "fixture-csrf" });
    if (route === detailPath(completed.id) && method === "GET") return download();
    throw new Error(`Unexpected request in export history fixture ${method} ${route}`);
  }));
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:http://localhost/export-fixture";
    static revokeObjectURL = () => {};
  });
  const saveToDisk = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const user = userEvent.setup();
  render(<QueryClientProvider client={client}><Router><Reports /></Router></QueryClientProvider>);
  async function chooseExportOption(name: string) {
    await user.click(screen.getByRole("button", { name: "Export report options" }));
    await user.click(await screen.findByRole("menuitem", { name }));
  }
  return { client, read, create, download, requests, saveToDisk, user, retire: () => retireOperationLifetime(signed),
    openHistory: () => chooseExportOption("View Export History"), exportView: () => chooseExportOption("Export Current View") };
}

function expectNoRows() {
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Download" })).not.toBeInTheDocument();
  expect(screen.queryByText(empty)).not.toBeInTheDocument();
}

function expectSigned(init?: RequestInit) {
  const headers = new Headers(init?.headers);
  expect(init?.credentials).toBe("include");
  expect(headers.get("x-capital-subject")).toBe(subject);
  expect(headers.get("x-capital-household")).toBe(household);
}

const retryHistory = () => screen.findByRole("button", { name: /retry|try again/i });
const historyError = () => screen.findByRole("alert");
const loadingHistory = () => waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/loading export history/i));

it.each(["refused", "malformed"])("shows a cold %s list as unavailable and retries only the list", async mode => {
  const view = mount(() => mode === "refused" ? refused() : json({ exports: null }));
  expect(view.requests).toEqual([]);
  await view.openHistory();
  expect(await historyError()).toHaveTextContent(/export history/i);
  expect(screen.queryByText(internalDiagnostic)).not.toBeInTheDocument();
  expect(screen.getByText("Annual report content")).toBeVisible();
  expectNoRows();
  const retry = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(retry.promise);
  try {
    await view.user.click(await retryHistory());
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(2));
    await loadingHistory();
    expectNoRows();
    expect(view.requests.map(({ route, method }) => [route, method])).toEqual([[listPath, "GET"], [listPath, "GET"]]);
    for (const { init } of view.requests) expectSigned(init);
  } finally {
    await act(async () => { retry.resolve(list(completed, pending, failed)); });
  }
  const table = await screen.findByRole("table");
  expect(within(table).getAllByRole("button", { name: "Download" })).toHaveLength(1);
  for (const row of [pending, failed]) {
    const element = within(table).getByRole("row", { name: new RegExp(row.exportType) });
    expect(within(element).getByText(row.status)).toBeVisible();
    expect(within(element).queryByRole("button", { name: "Download" })).not.toBeInTheDocument();
  }
  const current = within(table).getByRole("row", { name: /cashflow.*17.*completed/i });
  await view.user.click(within(current).getByRole("button", { name: "Download" }));
  await waitFor(() => expect(view.saveToDisk).toHaveBeenCalledTimes(1));
  expect(view.requests.at(-1)).toMatchObject({ route: detailPath(completed.id), method: "GET" });
  expectSigned(view.requests.at(-1)?.init);
  expect(view.create).not.toHaveBeenCalled();
});

it("withholds a refused warm list across close, offline reopen and a held reconnect read", async () => {
  const view = mount(() => list(old));
  await view.openHistory();
  expect(await screen.findByRole("row", { name: /spending.*41.*completed/i })).toBeVisible();
  const refresh = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(refresh.promise);
  try {
    await act(async () => { void view.client.invalidateQueries({ queryKey: key, exact: true }); });
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(2));
    await loadingHistory();
    expectNoRows();
  } finally {
    await act(async () => { refresh.resolve(refused()); });
  }
  expect(await historyError()).toHaveTextContent(/export history/i);
  expectNoRows();
  await view.user.click(screen.getByRole("button", { name: "Close" }));
  await act(async () => { onlineManager.setOnline(false); });
  const fresh = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(fresh.promise);
  try {
    await view.openHistory();
    expectNoRows();
    expect(view.read).toHaveBeenCalledTimes(2);
    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(3));
    await loadingHistory();
    expectNoRows();
  } finally {
    await act(async () => { fresh.resolve(list(completed)); });
  }
  expect(await screen.findByRole("row", { name: /cashflow.*17.*completed/i })).toBeVisible();
  expect(screen.queryByRole("row", { name: /spending.*41/i })).not.toBeInTheDocument();
  expect(view.requests.every(({ route, method }) => route === listPath && method === "GET")).toBe(true);
});

it("distinguishes a paused first read from a confirmed empty list", async () => {
  onlineManager.setOnline(false);
  const view = mount();
  await view.openHistory();
  await waitFor(() => expect(view.client.getQueryState(key)?.fetchStatus).toBe("paused"));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/waiting for a connection/i));
  expectNoRows();
  expect(view.requests).toEqual([]);
  await act(async () => { onlineManager.setOnline(true); });
  expect(await screen.findByText(empty)).toBeVisible();
  expect(view.requests).toHaveLength(1);
});

it("cancels an older first list read when export creation succeeds with history open", async () => {
  const older = Promise.withResolvers<Response>();
  const latest = Promise.withResolvers<Response>();
  const view = mount(() => older.promise);
  view.client.setQueryData(neighborKey, { exports: [old] });
  try {
    await view.openHistory();
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(1));
    expect(view.client.getQueryState(key)).toMatchObject({ data: undefined, fetchStatus: "fetching" });
    view.read.mockReturnValueOnce(latest.promise);
    await view.exportView();
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(2));
    expectNoRows();
    await act(async () => { latest.resolve(list(completed)); });
    expect(await screen.findByRole("row", { name: /cashflow.*17.*completed/i })).toBeVisible();
    await act(async () => { older.resolve(list(old)); });
    expect(view.client.getQueryData(key)).toEqual({ exports: [completed] });
    expect(view.client.getQueryState(neighborKey)?.isInvalidated).toBe(false);
    expect(view.client.getQueryData(neighborKey)).toEqual({ exports: [old] });
    expect(screen.queryByRole("row", { name: /spending.*41/i })).not.toBeInTheDocument();
    await waitFor(() => expect(view.saveToDisk).toHaveBeenCalledTimes(1));
    const posts = view.requests.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0].route).toBe(path);
    expectSigned(posts[0].init);
    expect(new Headers(posts[0].init?.headers).get("x-csrf-token")).toBe("fixture-csrf");
    expect(JSON.parse(posts[0].init?.body as string)).toEqual({
      reportType: "cashflow", format: "csv", startDate: "2026-01-01", endDate: "2026-12-31", interval: "month",
    });
  } finally {
    older.resolve(list(old));
    latest.resolve(list(completed));
  }
});

it("refreshes the exact list after creation with the history panel closed", async () => {
  const view = mount(() => list(old));
  await view.openHistory();
  expect(await screen.findByRole("row", { name: /spending.*41.*completed/i })).toBeVisible();
  await view.user.click(screen.getByRole("button", { name: "Close" }));
  const fresh = Promise.withResolvers<Response>();
  view.read.mockReturnValueOnce(fresh.promise);
  try {
    await view.exportView();
    await waitFor(() => expect(view.read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.saveToDisk).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("heading", { name: "Export history" })).not.toBeInTheDocument();
    await view.openHistory();
    expect(view.read).toHaveBeenCalledTimes(2);
    expectNoRows();
  } finally {
    await act(async () => { fresh.resolve(list(completed)); });
  }
  expect(await screen.findByRole("row", { name: /cashflow.*17.*completed/i })).toBeVisible();
  expect(view.create).toHaveBeenCalledTimes(1);
  expect(view.download).toHaveBeenCalledTimes(1);
});

it("cannot refresh, download or show an export error for a retired session's late creation response", async () => {
  const view = mount(() => list(old));
  await view.openHistory();
  expect(await screen.findByRole("row", { name: /spending.*41.*completed/i })).toBeVisible();
  const response = Promise.withResolvers<Response>();
  view.create.mockReturnValueOnce(response.promise);
  try {
    await view.exportView();
    await waitFor(() => expect(view.create).toHaveBeenCalledTimes(1));
    view.retire();
  } finally {
    await act(async () => { response.resolve(json(completed)); });
  }
  expect(view.read).toHaveBeenCalledTimes(1);
  expect(view.client.getQueryState(key)?.isInvalidated).toBe(false);
  expect(view.download).not.toHaveBeenCalled();
  expect(view.saveToDisk).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});
