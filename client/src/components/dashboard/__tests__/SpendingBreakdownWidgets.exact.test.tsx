import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import { SettingsProvider, useFormatters } from "@/contexts/SettingsContext";
import { reportKeys } from "@/hooks/use-reports";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import SpendingWidget from "../SpendingWidget";
import TopMerchantsWidget from "../TopMerchantsWidget";

type Slice = { name: string; value: number };
const chart = vi.hoisted(() => ({ slices: [] as Slice[] }));
vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
  PieChart: ({ children }: { children: ReactNode }) => <div data-testid="spending-pie">{children}</div>,
  Pie: ({ data }: { data: Slice[] }) => { chart.slices = data; return null; },
  Cell: () => null,
  Tooltip: ({ formatter }: { formatter: (value: number, name: string, item: { payload: Slice }) => [string, string] }) => {
    const first = chart.slices[0];
    if (!first) return null;
    const [label] = formatter(first.value, first.name, { payload: first });
    return <div data-testid="spending-tooltip">{label}</div>;
  },
}));

type Group = "merchant" | "categoryGroup";
type BreakdownItem = ReportsSpendingBreakdownResponse["items"][number];
const timezone = "Africa/Lusaka";
const month = { from: "2026-07-01", to: "2026-07-31" };
const path = "/api/reports/spending/breakdown";
const usd = (amount: string) => ({ amount, currency: "USD" });
const response = (data: unknown) => Response.json({ success: true, data });
const request = (groupBy: Group) => ({ ...month, groupBy, limit: 5, timezone });
const expectedRead = (groupBy: Group) => ({ ...request(groupBy), limit: "5" });

function item(groupBy: Group, id: string, label: string, amount: string, percent = 0): BreakdownItem {
  return { id, entityId: id, entityType: groupBy, label, value: usd(amount), percent };
}

function report(groupBy: Group, items?: BreakdownItem[], total = "90071992547509.93"): ReportsSpendingBreakdownResponse {
  return { range: { ...month, baseCurrency: "USD" }, groupBy, total: usd(total), items: items ?? [
    item(groupBy, "major", "Major purchase", "90071992547409.93", 100),
    item(groupBy, "routine", "Routine expense", "80.00"),
    item(groupBy, "smaller", "Small expense", "30.00"),
    item(groupBy, "minor", "Minor expense", "15.00"),
    item(groupBy, "refund", "Refunded group", "-10.00"),
  ] };
}

const widgets = [
  { group: "merchant", Widget: TopMerchantsWidget, loading: "Loading merchant spending", empty: "No merchant spend yet" },
  { group: "categoryGroup", Widget: SpendingWidget, loading: "Loading spending breakdown", empty: "No category spending yet" },
] as const;
const totalLabel = "$90.071.992.547.509,93";
const amountLabel = "$90.071.992.547.409,93";
const diagnostic = "Private synthetic spending report detail";

function DisplayFormatWitness() {
  const { formatCurrency } = useFormatters();
  return <span data-testid="breakdown-display-format">{formatCurrency("1.23", "USD")}</span>;
}

const waitForViewerFormat = () => waitFor(() => {
  expect(screen.getByTestId("breakdown-display-format")).toHaveTextContent(/^\$1,23$/);
});

function pointerDown(target: HTMLElement, pointerType: "touch" | "mouse") {
  const event = new Event("pointerdown", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  fireEvent(target, event);
}

let client: QueryClient | undefined;
let rootClassName: string;
let previouslyOnline: boolean;

beforeEach(() => {
  previouslyOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-17T12:00:00Z"));
  setHouseholdCalendarTimeZone(timezone);
  rootClassName = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(previouslyOnline);
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  chart.slices = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(group: Group, Widget: () => ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const read = vi.fn(async (_url: URL) => response(report(group)));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected test write to ${url.pathname}`);
    if (url.pathname === path) return read(url);
    if (url.pathname === "/api/settings/display") return response({ settings: {
      userId: "synthetic-viewer", timezone, numberFormat: "EU", currency: "ZMW", theme: "light",
    } });
    throw new Error(`Unexpected test GET to ${url.pathname}`);
  }));
  const onOuterKeyDown = vi.fn();
  const onOuterPointerDown = vi.fn();
  const show = () => render(<QueryClientProvider client={queryClient}>
    <SettingsProvider>
      <DisplayFormatWitness />
      <div onKeyDown={onOuterKeyDown} onPointerDown={onOuterPointerDown}><Widget /></div>
    </SettingsProvider>
  </QueryClientProvider>);
  return { queryClient, read, show, onOuterKeyDown, onOuterPointerDown, user: userEvent.setup() };
}

const line = (label: string) => within(screen.getByText(label, { exact: true }).parentElement!);
const retry = () => within(screen.getByRole("alert")).getByRole("button", { name: "Try again" });

it("renders exact signed merchant amounts and the API total including merchants beyond the returned five", async () => {
  const { read, show, onOuterKeyDown, onOuterPointerDown, user } = setup("merchant", TopMerchantsWidget);
  show();
  await waitForViewerFormat();

  expect(await screen.findByText(amountLabel, { exact: true })).toBeInTheDocument();
  expect(line("Major purchase").getByText(amountLabel, { exact: true })).toBeInTheDocument();
  expect(line("Refunded group").getByText("-$10,00", { exact: true })).toBeInTheDocument();
  expect(line("Total Spending").getByText(totalLabel, { exact: true })).toBeInTheDocument();
  const region = screen.getByRole("region", { name: "Merchant spending" });
  expect(region).toHaveClass("min-h-0", "overflow-y-auto");
  expect(region.querySelector(".overflow-y-auto")).toBeNull();
  expect(within(region).getByText("Refunded group", { exact: true })).toBeInTheDocument();
  expect(within(region).getByText(totalLabel, { exact: true })).toHaveClass("[overflow-wrap:anywhere]");
  expect(within(region).getByText("Major purchase", { exact: true })).toHaveClass("[overflow-wrap:anywhere]");
  await user.tab();
  expect(region).toHaveFocus();
  await user.keyboard("[Space]{Enter}");
  expect(onOuterKeyDown).not.toHaveBeenCalled();
  pointerDown(within(region).getByText("Refunded group", { exact: true }), "touch");
  expect(onOuterPointerDown).not.toHaveBeenCalled();
  pointerDown(region, "mouse");
  pointerDown(screen.getByText("Top Merchants", { exact: true }), "touch");
  expect(onOuterPointerDown).toHaveBeenCalledTimes(2);
  expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([expectedRead("merchant")]);
});

it("shows signed category refunds in the legend without giving them a pie slice", async () => {
  const { show, onOuterKeyDown, onOuterPointerDown, user } = setup("categoryGroup", SpendingWidget);
  show();
  await waitForViewerFormat();

  expect(await screen.findByText(totalLabel, { exact: true })).toBeInTheDocument();
  expect(line("Total").getByText(totalLabel, { exact: true })).toBeInTheDocument();
  expect(screen.getByTestId("spending-tooltip")).toHaveTextContent(amountLabel);
  expect(screen.getAllByText(amountLabel, { exact: true })).toHaveLength(2);
  expect(screen.getByText("Refunded group", { exact: true })).toBeInTheDocument();
  expect(screen.getByText("-$10,00", { exact: true })).toBeInTheDocument();
  expect(chart.slices.map(slice => slice.name)).toEqual(["Major purchase", "Routine expense", "Small expense", "Minor expense"]);
  expect(chart.slices.every(slice => Number.isFinite(slice.value) && slice.value > 0)).toBe(true);
  const region = screen.getByRole("region", { name: "Category spending" });
  expect(region).toHaveClass("min-h-0", "overflow-y-auto");
  expect(region.querySelector(".overflow-y-auto")).toBeNull();
  expect(within(region).getByText("Refunded group", { exact: true })).toHaveClass("[overflow-wrap:anywhere]");
  expect(within(region).getByText(totalLabel, { exact: true })).toHaveClass("[overflow-wrap:anywhere]");
  const pie = within(region).getByTestId("spending-pie");
  expect(pie).not.toHaveTextContent(totalLabel);
  expect(within(region).getByText(/chart slices show positive net spending/i))
    .toHaveTextContent("The total includes all categories and refunds.");
  await user.tab();
  expect(region).toHaveFocus();
  await user.keyboard("[Space]{Enter}");
  expect(onOuterKeyDown).not.toHaveBeenCalled();
  pointerDown(within(region).getByText("Refunded group", { exact: true }), "touch");
  expect(onOuterPointerDown).not.toHaveBeenCalled();
  pointerDown(region, "mouse");
  pointerDown(screen.getByText("Top Categories", { exact: true }), "touch");
  expect(onOuterPointerDown).toHaveBeenCalledTimes(2);
});

describe.each(widgets)("$group spending reads", ({ group, Widget, loading, empty }) => {
  it("waits during a cold offline read and loads after reconnect", async () => {
    onlineManager.setOnline(false);
    const { queryClient, read, show } = setup(group, Widget);
    show();
    await waitFor(() => expect(queryClient.getQueryState(reportKeys.spendingBreakdown(request(group)))?.fetchStatus).toBe("paused"));
    expect(screen.getByRole("status", { name: loading })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();

    await act(async () => { onlineManager.setOnline(true); });
    await waitForViewerFormat();
    expect(await screen.findByText(totalLabel, { exact: true })).toBeInTheDocument();
    expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([expectedRead(group)]);
  });

  it("distinguishes an empty result from a confirmed zero row", async () => {
    const { queryClient, read, show } = setup(group, Widget);
    read.mockResolvedValueOnce(response(report(group, [], "0.00")));
    show();
    await waitForViewerFormat();
    expect(await screen.findByText(empty, { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    read.mockResolvedValueOnce(response(report(group, [item(group, "zero", "Zero spend", "0.00")], "0.00")));
    await act(async () => { await queryClient.invalidateQueries({ queryKey: reportKeys.spendingBreakdown(request(group)), exact: true }); });
    expect(await screen.findByText("Zero spend", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
    expect(screen.getAllByText("$0,00", { exact: true })).toHaveLength(2);
    expect(screen.queryByTestId("spending-pie")).not.toBeInTheDocument();
  });

  it.each([
    { failure: "wrong range", corrupt: (data: ReportsSpendingBreakdownResponse) => ({ ...data, range: { ...data.range, to: "2026-07-17" } }) },
    { failure: "wrong grouping", corrupt: (data: ReportsSpendingBreakdownResponse) => ({ ...data, groupBy: "tag" }) },
    { failure: "empty items with a positive total", corrupt: (data: ReportsSpendingBreakdownResponse) => ({ ...data, items: [] }) },
    { failure: "empty items with a negative total", corrupt: (data: ReportsSpendingBreakdownResponse) => ({
      ...data, items: [], total: usd("-10.00"),
    }) },
    { failure: "an invalid reporting currency code", corrupt: (data: ReportsSpendingBreakdownResponse) => ({
      ...data, range: { ...data.range, baseCurrency: "U5D" }, total: { ...data.total, currency: "U5D" },
      items: data.items.map(row => ({ ...row, value: { ...row.value, currency: "U5D" } })),
    }) },
    { failure: "mixed value currency", corrupt: (data: ReportsSpendingBreakdownResponse) => ({ ...data,
      items: [{ ...data.items[0], value: { amount: "125.93", currency: "ZMW" } }, ...data.items.slice(1)] }) },
    { failure: "malformed total", corrupt: (data: ReportsSpendingBreakdownResponse) => ({ ...data, total: usd("9e13") }) },
  ])("withholds $failure until a valid GET retry", async ({ corrupt }) => {
    const { read, show, user } = setup(group, Widget);
    read.mockResolvedValueOnce(response(corrupt(report(group))));
    show();
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText(totalLabel)).not.toBeInTheDocument();
    expect(screen.queryByText("Major purchase")).not.toBeInTheDocument();
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
    expect(screen.queryByTestId("spending-pie")).not.toBeInTheDocument();
    await user.click(retry());
    await waitForViewerFormat();
    expect(await screen.findByText(totalLabel, { exact: true })).toBeInTheDocument();
    expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([expectedRead(group), expectedRead(group)]);
  });

  it("shows a negative total backed by a refund row", async () => {
    const { read, show } = setup(group, Widget);
    read.mockResolvedValueOnce(response(report(group, [item(group, "refund", "Refund only", "-12.34", 100)], "-12.34")));
    show();
    await waitForViewerFormat();

    expect(await screen.findByText("Refund only", { exact: true })).toBeInTheDocument();
    expect(await screen.findAllByText("-$12,34", { exact: true })).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
    expect(screen.queryByTestId("spending-pie")).not.toBeInTheDocument();
  });

  it("withdraws warm figures after a failed refresh and shows safe Retry guidance", async () => {
    const { queryClient, read, show, user } = setup(group, Widget);
    const { container } = show();
    await waitForViewerFormat();
    expect(await screen.findByText(totalLabel, { exact: true })).toBeInTheDocument();
    read.mockResolvedValueOnce(Response.json({ success: false, error: { message: diagnostic } }, { status: 503 }));
    const queryKey = reportKeys.spendingBreakdown(request(group));
    await act(async () => { await queryClient.invalidateQueries({ queryKey, exact: true }); });

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(queryClient.getQueryData(queryKey)).toEqual(report(group));
    expect(container).not.toHaveTextContent(diagnostic);
    expect(screen.queryByText(totalLabel)).not.toBeInTheDocument();
    expect(screen.queryByText("Major purchase")).not.toBeInTheDocument();
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
    expect(screen.queryByTestId("spending-pie")).not.toBeInTheDocument();

    read.mockResolvedValueOnce(response(report(group, [item(group, "new", "Confirmed new group", "89.25", 100)], "89.25")));
    await user.click(retry());
    expect(await screen.findByText("Confirmed new group", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(totalLabel)).not.toBeInTheDocument();
    expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams)))
      .toEqual([expectedRead(group), expectedRead(group), expectedRead(group)]);
  });
});
