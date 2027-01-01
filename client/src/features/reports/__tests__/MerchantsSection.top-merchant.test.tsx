import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportsSpendingBreakdownResponse, ReportsSpendingTrendResponse } from "@shared/reports";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { MerchantsFilters } from "../components/MerchantsFilters";
import { MerchantsSection } from "../components/MerchantsSection";
import { useMerchantFilters } from "../hooks/useMerchantFilters";

vi.mock("../components/MerchantsSection/components/MerchantsChartsRow", () => ({ MerchantsChartsRow: () => null }));
vi.mock("../components/MerchantsSection/components/MerchantTrendChart", () => ({ MerchantTrendChart: () => null }));

const identity = { subject: "11111111-1111-4111-8111-111111111111", household: "22222222-2222-4222-8222-222222222222" };
const juniperId = "33333333-3333-4333-8333-333333333333";
const cobaltId = "44444444-4444-4444-8444-444444444444";
const juniper = "Juniper Cafe";
const cobalt = "Cobalt Books";
const yearRange = { from: "2026-01-01", to: "2026-12-31" };
const monthRange = { from: "2026-11-01", to: "2026-11-30" };
const timezone = "Africa/Lusaka";
const json = (data: unknown) => Response.json({ success: true, data });

function breakdown(juniperSpend: string, cobaltSpend: string, total: string, currency = "ZMW"): ReportsSpendingBreakdownResponse {
  const row = (id: string, label: string, amount: string): ReportsSpendingBreakdownResponse["items"][number] => ({
    id, label, entityId: id, entityType: "merchant", value: { amount, currency },
    percent: Number(total) === 0 ? 0 : Number(amount) / Number(total) * 100,
  });
  return {
    range: { ...monthRange, baseCurrency: currency }, groupBy: "merchant", total: { amount: total, currency },
    items: [row(juniperId, juniper, juniperSpend), row(cobaltId, cobalt, cobaltSpend)],
  };
}

function MerchantReport() {
  const data = useMerchantFilters({ yearRange });
  return <>
    <MerchantsFilters filters={data.filters} />
    <MerchantsSection {...data} currency={null} />
  </>;
}

let client: QueryClient | undefined;
let rootClass: string;
beforeEach(() => {
  rootClass = document.documentElement.className;
  activateOperationLifetime(createOperationLifetime(identity));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-18T12:00:00Z"));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  setCalendarTimeZone(null);
  document.documentElement.className = rootClass;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(report: ReportsSpendingBreakdownResponse, categoryReport?: ReportsSpendingBreakdownResponse) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  const baseCurrency = report.range.baseCurrency;
  const readMerchants = vi.fn(() => json(report));
  const trend: ReportsSpendingTrendResponse = { range: { ...report.range, interval: "month" },
    compare: "none", totals: { current: { amount: "0.00", currency: baseCurrency } }, series: [] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === "/api/settings/display") {
      return json({ settings: { userId: identity.subject, theme: "light", currency: "EUR", timezone } });
    }
    if (url.pathname === "/api/merchants") return json({ merchants: [
      { id: juniperId, name: juniper, category: "Dining" }, { id: cobaltId, name: cobalt, category: "Books" },
    ] });
    if (url.pathname === "/api/reports/spending/trend") return json(trend);
    if (url.pathname === "/api/reports/spending/breakdown") {
      if (url.searchParams.get("groupBy") === "merchant") return readMerchants();
      if (url.searchParams.get("groupBy") === "merchantCategory") return json(categoryReport ?? { ...report,
        groupBy: "merchantCategory", items: [], total: { amount: "0.00", currency: baseCurrency },
      });
    }
    throw new Error(`Unexpected read of ${url.pathname}${url.search}`);
  });
  const user = userEvent.setup();
  render(<QueryClientProvider client={queryClient}><SettingsProvider><MerchantReport /></SettingsProvider></QueryClientProvider>);
  await screen.findByRole("columnheader", { name: "Merchant" });
  return { user, readMerchants, async sortByName() {
    await user.click(screen.getByRole("combobox", { name: "Sort by" }));
    await user.click(await screen.findByRole("option", { name: "Name (A-Z)" }));
    expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveTextContent("Name (A-Z)");
  } };
}

function merchantTable() {
  const table = screen.getByRole("columnheader", { name: "Merchant" }).closest("table");
  if (!table) throw new Error("Missing merchant table");
  return within(table);
}

function displayedMerchants() {
  return merchantTable().getAllByRole("row").slice(1).map(row => within(row).getAllByRole("cell")[0].textContent);
}

const summary = (label: string) => screen.getByText(label, { exact: true }).parentElement;
const expectTop = (merchant: string, share: string) => {
  expect(summary("Top merchant")).toHaveTextContent(new RegExp(`^Top merchant\\s*${merchant}$`));
  expect(summary("Top share")?.textContent?.replace(/^Top share\s*/, "")).toBe(share);
};

it("sorts rows by name while keeping the highest spender and its share", async () => {
  const view = await mount(breakdown("30.00", "20.00", "50.00"));
  expect(displayedMerchants()).toEqual([juniper, cobalt]);
  expectTop(juniper, "60.0%");
  await view.sortByName();
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expectTop(juniper, "60.0%");
  expect(view.readMerchants).toHaveBeenCalledTimes(1);
});

it("rounds the 50.15% share to 50.2% in both the summary and merchant row", async () => {
  const view = await mount(breakdown("10.03", "9.97", "20.00"));
  function expectRoundedShare() {
    expectTop(juniper, "50.2%");
    const row = merchantTable().getByRole("row", { name: /^Juniper Cafe\b/ });
    expect(within(row).getAllByRole("cell").at(-1)).toHaveTextContent(/^50\.2%$/);
  }
  expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveTextContent("Top spend");
  expect(displayedMerchants()).toEqual([juniper, cobalt]);
  expectRoundedShare();
  await view.sortByName();
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expectRoundedShare();
});

it("uses the reported full total until a filter selects a displayed subtotal", async () => {
  const view = await mount(breakdown("30.00", "20.00", "100.00"));
  await view.sortByName();
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expect(summary("Total spend")).toHaveTextContent(/K\s*100\.00/);
  expectTop(juniper, "30.0%");

  const search = screen.getByRole("textbox", { name: "Filter merchants" });
  await view.user.type(search, "a"); // Both names match; the filtered denominator is now just these rows.
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expect(summary("Total spend")).toHaveTextContent(/K\s*50\.00/);
  expectTop(juniper, "60.0%");

  await view.user.clear(search);
  await view.user.type(search, "Cobalt");
  expect(displayedMerchants()).toEqual([cobalt]);
  expectTop(cobalt, "100.0%");
  await view.user.clear(search);
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expectTop(juniper, "30.0%");
});

it("keeps a zero share when a positive spend and a refund offset", async () => {
  const view = await mount(breakdown("12.50", "-12.50", "0.00"));
  expect(displayedMerchants()).toEqual([juniper]);
  expectTop(juniper, "0.0%");
  // The default minimum hides refunds. Include the signed refund from the same read.
  fireEvent.change(screen.getByRole("spinbutton", { name: "Min spend" }), { target: { value: "-12.50" } });
  await view.user.type(screen.getByRole("textbox", { name: "Filter merchants" }), "a");
  await view.sortByName();
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expect(summary("Total spend")).toHaveTextContent(/K\s*0\.00/);
  expectTop(juniper, "0.0%");
});

it("uses the exact decimal winner when converting the two amounts to Number would tie", async () => {
  const lower = "90071992547409.93";
  const higher = "90071992547409.94";
  expect(Number(lower)).toBe(Number(higher));
  expect(cobaltId > juniperId).toBe(true); // The ID tie-break would incorrectly pick Juniper after conversion to Number.
  const view = await mount(breakdown(lower, higher, "200000000000000.00", "USD"));
  await view.sortByName();
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expect(summary("Total spend")).toHaveTextContent(/(?:US)?\$\s*200,000,000,000,000\.00/);
  expectTop(cobalt, "45.0%");
});

it("shows exact USD amounts in the merchant and category tables and in Total spend", async () => {
  const report = breakdown("90071992547409.93", "90071992547409.94", "180143985094819.87", "USD");
  await mount(report, {
    ...report,
    groupBy: "merchantCategory",
    items: report.items.map(item => {
      const label = item.id === juniperId ? "Dining" : "Books";
      return { ...item, id: label, entityId: label, entityType: "merchantCategory" as const, label };
    }),
  });

  const dining = await screen.findByRole("row", { name: /^Dining\b/ });
  const books = screen.getByRole("row", { name: /^Books\b/ });
  const juniperRow = merchantTable().getByRole("row", { name: /^Juniper Cafe\b/ });
  const cobaltRow = merchantTable().getByRole("row", { name: /^Cobalt Books\b/ });
  for (const row of [dining, juniperRow]) {
    expect(within(row).getAllByRole("cell")[1]).toHaveTextContent(/^US\$90,071,992,547,409\.93$/);
  }
  for (const row of [books, cobaltRow]) {
    expect(within(row).getAllByRole("cell")[1]).toHaveTextContent(/^US\$90,071,992,547,409\.94$/);
  }
  expect(summary("Total spend")).toHaveTextContent(/^Total spend\s*US\$180,143,985,094,819\.87$/);
});

it("uses the lower merchant ID for equal spends independently of the first displayed row", async () => {
  const tied = breakdown("10.00", "10.00", "20.00");
  tied.items.reverse();
  expect(juniperId < cobaltId).toBe(true);
  const view = await mount(tied);
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expectTop(juniper, "50.0%");
  await view.sortByName();
  expect(displayedMerchants()).toEqual([cobalt, juniper]);
  expectTop(juniper, "50.0%");
});
