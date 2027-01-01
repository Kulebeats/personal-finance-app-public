import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { ReportsSpendingBreakdownResponse, ReportsSpendingTrendResponse } from "@shared/reports";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { Router } from "wouter";
import { reportKeys as realReportKeys } from "@/hooks/use-reports";
import { clearCsrfToken } from "@/lib/csrf";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import Reports from "@/pages/Reports";

vi.mock("wouter", async original => ({ ...(await original<typeof import("wouter")>()), useSearch: () => "year=2026" }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/reports/AnnualDashboard", () => ({ default: () => null }));
vi.mock("@/components/reports/WidgetGalleryModal", () => ({ WidgetGalleryModal: () => null }));
vi.mock("@/components/reports/WidgetOnboardingModal", () => ({ WidgetOnboardingModal: () => null }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useWidgetOnboarding: () => ({ hasCompletedSetup: true, isLoading: false }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
const save = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/protected-media", async original => ({ ...(await original<typeof import("@/lib/protected-media")>()),
  downloadProtectedResource: save }));

vi.mock("@/components/ui/chart", async original => ({ ...(await original<typeof import("@/components/ui/chart")>()),
  ChartContainer: ({ config, children }: { config: Record<string, { label?: ReactNode }>; children: ReactNode }) => (
    <div data-fixture-labels={Object.values(config).map(({ label }) => label).join(",")}>{children}</div>
  ),
}));

// Keep the real report panels. Read the props handed to Recharts without requiring SVG layout.
vi.mock("recharts", async original => {
  const actual = await original<typeof import("recharts")>();
  const { createContext, useContext } = await import("react");
  type Row = Record<string, string | number>;
  const Rows = createContext<Row[]>([]);
  function values(kind: string, rows: Row[], key: string) {
    return <ol aria-label={kind}>{rows.map((row, index) => <li key={index}>{String(row[key])}</li>)}</ol>;
  }
  return {
    ...actual, BarChart: () => null, CartesianGrid: () => null, YAxis: () => null, Tooltip: () => null,
    PieChart: ({ children }: { children: ReactNode }) => <section aria-label="Merchant category plot">{children}</section>,
    Pie: ({ data, dataKey }: { data: Row[]; dataKey: string }) => <dl>{data.map((row, index) => (
      <div key={index}><dt>{row.label}</dt><dd>{row[dataKey]}</dd></div>
    ))}</dl>,
    LineChart: ({ data, children }: { data: Row[]; children: ReactNode }) => (
      <Rows.Provider value={data}><section aria-label="Merchant trend plot">{children}</section></Rows.Provider>
    ),
    XAxis: ({ dataKey }: { dataKey: string }) => values("Trend dates", useContext(Rows), dataKey),
    Line: ({ dataKey }: { dataKey: string }) => values("Trend amounts", useContext(Rows), dataKey),
  };
});

export const reportKeys = realReportKeys;

export const origin = { subject: "11111111-1111-4111-8111-111111111111", household: "22222222-2222-4222-8222-222222222222" };
export const xId = "33333333-3333-4333-8333-333333333333";
export const cafeId = "44444444-4444-4444-8444-444444444444";
export const timezone = "Africa/Lusaka";
export const month = { from: "2026-11-01", to: "2026-11-30" };
export const year = { from: "2026-01-01", to: "2026-12-31" };
export const breakdownPath = "/api/reports/spending/breakdown";
export const trendPath = "/api/reports/spending/trend";
export const privateDetail = "Private merchant panel diagnostic";
const money = (amount: string) => ({ amount, currency: "ZMW" });
export const json = (data: unknown) => Response.json({ success: true, data });
export const refuse = (status: number) => Response.json({ success: false, error: {
  code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: privateDetail,
} }, { status });

const row = (id: string, label: string, amount: string, entityType: "merchant" | "merchantCategory") => (
  { id, entityId: id, label, value: money(amount), percent: 100, entityType }
);
function breakdown(range: typeof month, groupBy: "merchant" | "merchantCategory", total: string,
  items: ReportsSpendingBreakdownResponse["items"]): ReportsSpendingBreakdownResponse {
  return { groupBy, range: { ...range, baseCurrency: "ZMW" }, total: money(total), items };
}
export const categories = (range = month) => breakdown(range, "merchantCategory", "30.00", [
  row("Dining", "Dining", "24.00", "merchantCategory"), row("  ", "  ", "6.00", "merchantCategory"),
]);
export const newCategories = (range = month) => breakdown(range, "merchantCategory", "11.25", [
  row("Coffee & cake", "Coffee & cake", "11.25", "merchantCategory"),
]);
export const emptyCategories = () => breakdown(month, "merchantCategory", "0.00", []);
export function trend(amount: string, range = month): ReportsSpendingTrendResponse {
  return { range: { ...range, baseCurrency: "ZMW", interval: "month" }, compare: "none", totals: { current: money(amount) },
    series: [{ date: range.from, current: money(amount) }] };
}

function paramsRange(url: URL) {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!from || !to) throw new Error("Missing report range");
  return { from, to };
}

export type HttpCall = { url: URL; method: string; init?: RequestInit };
export type Reply = (url: URL) => Response | Promise<Response>;
let client: QueryClient | undefined;
let previousOnline: boolean;
beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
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
  onlineManager.setOnline(previousOnline);
  vi.useRealTimers();
  save.mockClear();
  vi.unstubAllGlobals();
});

export function mount({ readCategory, readTrend }: { readCategory?: Reply; readTrend?: Reply } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  // Keep the unrelated directory read fresh while the real report queries reconnect.
  queryClient.setQueryDefaults(["merchants"], { staleTime: Infinity });
  client = queryClient;
  const category = vi.fn<Reply>(readCategory ?? (url => json(categories(paramsRange(url)))));
  const selected = vi.fn<Reply>(readTrend ?? (url => json(trend(url.searchParams.get("merchantId") === xId ? "24.00" : "46.00", paramsRange(url)))));
  const calls: HttpCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ url, method, init });
    if (url.pathname === breakdownPath && method === "GET") {
      if (url.searchParams.get("groupBy") === "merchantCategory") return category(url);
      if (url.searchParams.get("groupBy") === "merchant") return json(breakdown(paramsRange(url), "merchant", "97.00", [
        row(xId, "x", "50.00", "merchant"), row(cafeId, "Juniper Cafe", "40.00", "merchant"),
        row("no-merchant", "No merchant", "7.00", "merchant"),
      ]));
    }
    if (url.pathname === trendPath && method === "GET" && [xId, cafeId].includes(url.searchParams.get("merchantId") ?? "")) {
      return selected(url);
    }
    if (url.pathname === "/api/merchants" && method === "GET") return json({ merchants: [
      { id: xId, name: "x", category: "Dining" }, { id: cafeId, name: "Juniper Cafe", category: "Dining" },
    ] });
    if (url.pathname === "/api/csrf-token" && method === "GET") return Response.json({ csrfToken: "fixture-csrf" });
    if (url.pathname === "/api/reports/exports") return method === "POST" ? json({ id: "fixture-export" }) : json({ exports: [] });
    throw new Error(`Unexpected ${method} ${url.pathname}${url.search}`);
  });
  const user = userEvent.setup();
  render(<QueryClientProvider client={queryClient}><Router><Reports /></Router></QueryClientProvider>);
  return { queryClient, category, selected, calls, user, save,
    open: () => user.click(screen.getByRole("button", { name: "Merchants report tab" })),
    async exportMenu() {
      await act(async () => { await user.click(screen.getByRole("button", { name: "Export report options" })); });
      return screen.findByRole("menuitem", { name: "Export Current View" });
    },
  };
}

export function merchantTable() {
  const table = screen.getByRole("columnheader", { name: "Merchant" }).closest("table");
  if (!table) throw new Error("Missing primary merchant table");
  return within(table);
}

export function expectSigned(call: HttpCall) {
  const headers = new Headers(call.init?.headers);
  expect(call.init?.credentials).toBe("include");
  expect(headers.get("x-capital-subject")).toBe(origin.subject);
  expect(headers.get("x-capital-household")).toBe(origin.household);
}
