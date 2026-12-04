import type { MouseEvent as ReactMouseEvent, MouseEventHandler, ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "csv-parse/sync";
import { afterEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import { clearCsrfToken } from "@/lib/csrf";
import { downloadProtectedResource } from "@/lib/protected-media";
import Reports from "@/pages/Reports";
import { reportsExportService } from "../../../../server/modules/reports/reports.export.service";
import { exportReportSchema } from "../../../../server/modules/reports/reports.validation";

const from = "2026-11-01";
const to = "2026-11-30";
const juniper = "Juniper Cafe";
const cobalt = "Cobalt Books";
const juniperId = "11111111-1111-4111-8111-111111111111";
const cobaltId = "22222222-2222-4222-8222-222222222222";
const breakdown: ReportsSpendingBreakdownResponse = {
  range: { from, to, baseCurrency: "ZMW" },
  groupBy: "merchant",
  total: { amount: "50.00", currency: "ZMW" },
  items: [
    { id: juniperId, entityId: juniperId, entityType: "merchant", label: juniper, value: { amount: "30.00", currency: "ZMW" }, percent: 60 },
    { id: cobaltId, entityId: cobaltId, entityType: "merchant", label: cobalt, value: { amount: "20.00", currency: "ZMW" }, percent: 40 },
  ],
};
const zeroNetBreakdown: ReportsSpendingBreakdownResponse = {
  ...breakdown,
  total: { amount: "0.00", currency: "ZMW" },
  items: [
    { ...breakdown.items[0], value: { amount: "12.50", currency: "ZMW" }, percent: 0 },
    { ...breakdown.items[1], value: { amount: "-12.50", currency: "ZMW" }, percent: 0 },
  ],
};

vi.mock("@/hooks/use-reports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-reports")>();
  const idle = () => ({ data: undefined, isLoading: false });
  return {
    ...actual,
    useReportsSpendingBreakdown: ({ groupBy }: { groupBy: string }) =>
      ({ data: groupBy === "merchant" ? breakdown : undefined, isLoading: false }),
    useReportsSpendingTrend: idle,
    useReportsSankey: idle,
    useReportsCashflow: idle,
    useReportsNetWorth: idle,
    useReportsSavingsRate: idle,
    useReportsExports: idle,
    useCurrentYearRange: () => ({ from: "2026-01-01", to: "2026-12-31", year: 2026 }),
    useCurrentMonthRange: () => ({ from, to }),
    useLastNMonthsRange: () => ({ from: "2026-09-01", to }),
  };
});
vi.mock("@/hooks/use-settings", () => ({ useMerchants: () => ({ data: [] }) }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useWidgetOnboarding: () => ({ hasCompletedSetup: true, isLoading: false }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@/components/reports/AnnualDashboard", () => ({ default: () => null }));
vi.mock("@/components/reports/WidgetOnboardingModal", () => ({ WidgetOnboardingModal: () => null }));
vi.mock("@/components/reports/WidgetGalleryModal", () => ({ WidgetGalleryModal: () => null }));
vi.mock("@/features/reports/components/MerchantsSection/components/MerchantsChartsRow", () => ({ MerchantsChartsRow: () => null }));
vi.mock("@/features/reports/components/MerchantsSection/components/MerchantTrendChart", () => ({ MerchantTrendChart: () => null }));
vi.mock("@/lib/protected-media", () => ({ downloadProtectedResource: vi.fn(async () => undefined) }));

// The real ReportHeader renders and wires the action. Substitute only the
// menu primitives so Radix portal/focus teardown stays outside this witness.
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { cloneElement, createContext, useContext, useState } = await import("react");
  const MenuState = createContext({ open: false, setOpen: (_open: boolean) => {} });
  type Children = { children?: ReactNode };
  type Trigger = ReactElement<{ "aria-expanded"?: boolean; onClick?: MouseEventHandler<HTMLButtonElement> }>;

  return {
    DropdownMenu: ({ children }: Children) => {
      const [open, setOpen] = useState(false);
      return <MenuState.Provider value={{ open, setOpen }}>{children}</MenuState.Provider>;
    },
    DropdownMenuTrigger: ({ children }: { children: Trigger }) => {
      const { open, setOpen } = useContext(MenuState);
      return cloneElement(children, {
        "aria-expanded": open,
        onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
          children.props.onClick?.(event);
          if (!event.defaultPrevented) setOpen(!open);
        },
      });
    },
    DropdownMenuContent: ({ children }: Children) => {
      const { open } = useContext(MenuState);
      return open ? <div role="menu">{children}</div> : null;
    },
    DropdownMenuItem: ({ children, onClick, disabled }: Children & {
      onClick?: MouseEventHandler<HTMLButtonElement>;
      disabled?: boolean;
    }) => {
      const { setOpen } = useContext(MenuState);
      return <button type="button" role="menuitem" aria-disabled={disabled || undefined} onClick={event => {
        onClick?.(event);
        setOpen(false);
      }}>{children}</button>;
    },
    DropdownMenuLabel: ({ children }: Children) => <span>{children}</span>,
    DropdownMenuSeparator: () => null,
    DropdownMenuSub: () => null,
    DropdownMenuSubTrigger: () => null,
    DropdownMenuSubContent: () => null,
    DropdownMenuRadioGroup: () => null,
    DropdownMenuRadioItem: () => null,
  };
});

vi.mock("../../../../server/db", () => ({ db: {} }));
vi.mock("../../../../server/repositories/reports", () => ({
  spendingReportRepository: {
    getSpendingBreakdown: async (_household: string, { merchantId }: { merchantId?: string }) => ({
      ...breakdown,
      items: merchantId ? breakdown.items.filter(item => item.entityId === merchantId) : breakdown.items,
    }),
  },
}));

function merchantTableShares() {
  const table = screen.getByRole("columnheader", { name: /^Merchant$/ }).closest("table")!;
  return within(table).getAllByRole("row").slice(1).map(row => {
    const [label, , share] = within(row).getAllByRole("cell");
    return [label.textContent, share.textContent];
  });
}

function merchantCsvRows(csv: string) {
  return parse<Record<string, string>>(csv, { columns: true, skip_empty_lines: true })
    .map(({ groupBy, label, amount, currency, percent }) => ({ groupBy, label, amount, currency, percent }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  clearCsrfToken();
});

async function mountMerchantExportFixture() {
  const captured: { body: unknown; csv: Awaited<ReturnType<typeof reportsExportService.generateExportFile>> }[] = [];
  clearCsrfToken();
  vi.stubGlobal("fetch", async (path: RequestInfo | URL, init?: RequestInit) => {
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "test-csrf" });
    if (path !== "/api/reports/exports" || init?.method !== "POST" || typeof init.body !== "string") {
      throw new Error(`Unexpected fetch in merchant export fixture: ${String(path)}`);
    }
    const body: unknown = JSON.parse(init.body);
    const csv = await reportsExportService.generateExportFile("synthetic-household", "synthetic-actor", "household", exportReportSchema.parse(body));
    captured.push({ body, csv });
    return Response.json({ success: true, data: { id: `export-${captured.length}` } });
  });

  const user = userEvent.setup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Router><Reports /></Router></QueryClientProvider>);
  await act(async () => {
    await user.click(screen.getByRole("button", { name: "Merchants report tab" }));
  });

  async function exportCurrentView(count: number) {
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Export report options" }));
    });
    const currentView = await screen.findByRole("menuitem", { name: "Export Current View" });
    await act(async () => {
      await user.click(currentView);
    });
    await waitFor(() => expect(downloadProtectedResource).toHaveBeenCalledTimes(count));
  }

  return { captured, user, exportCurrentView };
}

it("exports only the rows shown after searching Reports Merchants", async () => {
  const { captured, user, exportCurrentView } = await mountMerchantExportFixture();
  expect(merchantTableShares()).toEqual([[juniper, "60.0%"], [cobalt, "40.0%"]]);
  await exportCurrentView(1);
  await act(async () => {
    await user.type(screen.getByPlaceholderText("Filter merchants..."), "juniper");
  });
  expect(merchantTableShares()).toEqual([[juniper, "100.0%"]]);
  await exportCurrentView(2);

  expect(captured).toHaveLength(2);
  const [unfiltered, filtered] = captured;
  for (const { body } of captured) {
    expect(body).toMatchObject({ reportType: "spending", format: "csv", startDate: from, endDate: to, groupBy: "merchant", limit: "25" });
  }
  expect(unfiltered.csv.recordCount).toBe(2);
  const juniperRow = { groupBy: "merchant", label: juniper, amount: "30.00", currency: "ZMW" };
  const cobaltRow = { groupBy: "merchant", label: cobalt, amount: "20.00", currency: "ZMW" };
  expect(merchantCsvRows(unfiltered.csv.content)).toEqual([{ ...juniperRow, percent: "60" }, { ...cobaltRow, percent: "40" }]);
  expect.soft(filtered.body, "Search narrowed the table but left the export POST unchanged").not.toEqual(unfiltered.body);
  expect(merchantCsvRows(filtered.csv.content), "CSV rows should match the filtered Merchants table")
    .toEqual([{ ...juniperRow, percent: "100" }]);
  expect(unfiltered.body).not.toHaveProperty("merchantViewPercentBase");
  expect(filtered.body).toMatchObject({ merchantViewIds: [juniperId], merchantViewPercentBase: "selected" });
});

const merchantExport = { reportType: "spending", format: "csv", startDate: from, endDate: to, groupBy: "merchant", limit: "10" };

it("shows and exports zero merchant shares when positive and negative spending offset", async () => {
  const reportsHooks = await import("@/hooks/use-reports");
  const { spendingReportRepository } = await import("../../../../server/repositories/reports");
  const original = reportsHooks.useReportsSpendingBreakdown;
  const query = vi.spyOn(reportsHooks, "useReportsSpendingBreakdown").mockImplementation((params, options) => {
    const result = original(params, options);
    return params.groupBy === "merchant" ? { ...result, data: zeroNetBreakdown } as typeof result : result;
  });
  const read = vi.spyOn(spendingReportRepository, "getSpendingBreakdown").mockResolvedValue(zeroNetBreakdown);
  try {
    const { captured, user, exportCurrentView } = await mountMerchantExportFixture();
    const topShare = screen.getByText("Top share").parentElement!;
    expect(merchantTableShares()).toEqual([[juniper, "0.0%"]]);
    expect(topShare).toHaveTextContent(/^Top share\s*0\.0%$/);
    await exportCurrentView(1);

    // The default minimum omits refunds. Lower it and search for a match in both labels.
    fireEvent.change(screen.getByPlaceholderText("Min spend"), { target: { value: "-12.50" } });
    await act(async () => {
      await user.type(screen.getByPlaceholderText("Filter merchants..."), "a");
    });
    expect(merchantTableShares()).toEqual([[juniper, "0.0%"], [cobalt, "0.0%"]]);
    expect(topShare).toHaveTextContent(/^Top share\s*0\.0%$/);
    await exportCurrentView(2);

    expect(captured).toHaveLength(2);
    const [unfiltered, filtered] = captured;
    expect(unfiltered.body).toMatchObject({ merchantViewIds: [juniperId] });
    expect(unfiltered.body).not.toHaveProperty("merchantViewPercentBase");
    expect(filtered.body).toMatchObject({ merchantViewIds: [juniperId, cobaltId], merchantViewPercentBase: "selected" });
    const positiveRow = { groupBy: "merchant", label: juniper, amount: "12.50", currency: "ZMW", percent: "0" };
    const negativeRow = { groupBy: "merchant", label: cobalt, amount: "-12.50", currency: "ZMW", percent: "0" };
    expect(merchantCsvRows(unfiltered.csv.content)).toEqual([positiveRow]);
    expect(merchantCsvRows(filtered.csv.content)).toEqual([positiveRow, negativeRow]);
  } finally {
    query.mockRestore();
    read.mockRestore();
  }
});

it("withholds the merchant export until a current view is available and exports a loaded empty view", async () => {
  const reportsHooks = await import("@/hooks/use-reports");
  const original = reportsHooks.useReportsSpendingBreakdown;
  let merchantBreakdown: ReportsSpendingBreakdownResponse | undefined;
  let isLoading = true;
  let isError = false;
  let isFetching = false;
  const read = vi.spyOn(reportsHooks, "useReportsSpendingBreakdown").mockImplementation((params, options) => {
    const result = original(params, options);
    return params.groupBy === "merchant"
      ? { ...result, data: merchantBreakdown, isLoading, isError, isFetching } as typeof result
      : result;
  });
  const captured: unknown[] = [];
  vi.stubGlobal("fetch", async (path: RequestInfo | URL, init?: RequestInit) => {
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "test-csrf" });
    if (path !== "/api/reports/exports" || init?.method !== "POST" || typeof init.body !== "string") {
      throw new Error(`Unexpected fetch in merchant export fixture: ${String(path)}`);
    }
    captured.push(JSON.parse(init.body));
    return Response.json({ success: true, data: { id: "loaded-empty-export" } });
  });

  const user = userEvent.setup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => <QueryClientProvider client={queryClient}><Router><Reports /></Router></QueryClientProvider>;
  async function click(target: HTMLElement) {
    await act(async () => {
      await user.click(target);
    });
  }
  try {
    const { rerender } = render(page());
    await click(screen.getByRole("button", { name: "Merchants report tab" }));
    async function openExport() {
      await click(screen.getByRole("button", { name: "Export report options" }));
      return screen.getByRole("menuitem", { name: "Export Current View" });
    }

    async function assertExportBlocked(action: HTMLElement) {
      expect(action).toHaveAttribute("aria-disabled", "true");
      // The stub forwards the click so the handler guard is exercised as well.
      await click(action);
      expect(captured).toEqual([]);
    }

    await assertExportBlocked(await openExport());
    isLoading = false;
    rerender(page());
    await assertExportBlocked(await openExport());

    merchantBreakdown = breakdown;
    isFetching = true;
    rerender(page());
    const cachedAction = await openExport();
    expect(cachedAction).not.toHaveAttribute("aria-disabled");
    isFetching = false;
    isError = true;
    rerender(page());
    await assertExportBlocked(cachedAction);

    merchantBreakdown = { ...breakdown, total: { amount: "0.00", currency: "ZMW" }, items: [] };
    isError = false;
    rerender(page());
    await click(await openExport());
    await waitFor(() => expect(downloadProtectedResource).toHaveBeenCalledTimes(1));
    expect(captured).toEqual([{ ...merchantExport, limit: "25", merchantViewIds: [] }]);
  } finally {
    read.mockRestore();
  }
});

it("projects only authoritative merchant rows in view order and preserves broad and empty CSV behavior", async () => {
  const { spendingReportRepository } = await import("../../../../server/repositories/reports");
  const noMerchant = { id: "no-merchant", entityId: "no-merchant", entityType: "merchant" as const,
    label: "No merchant", value: { amount: "8.00", currency: "ZMW" }, percent: 13.79 };
  const other = { ...noMerchant, id: "other", entityId: "other", label: "Other" };
  const [juniperItem, cobaltItem] = breakdown.items;
  const authoritativeItems = [{ ...juniperItem, percent: 51.72 }, { ...cobaltItem, percent: 34.48 }, noMerchant];
  const read = vi.spyOn(spendingReportRepository, "getSpendingBreakdown").mockImplementation(async (_household, query) => ({
    ...breakdown, total: { amount: "58.00", currency: "ZMW" },
    items: [...authoritativeItems, ...(query.includeOther ? [other] : [])],
  }));
  const generate = (body: typeof merchantExport & { merchantViewIds?: string[]; merchantViewPercentBase?: "selected" }) =>
    reportsExportService.generateExportFile("synthetic-household", "synthetic-actor", "mine", exportReportSchema.parse(body));
  try {
    const foreignId = "33333333-3333-4333-8333-333333333333";
    const selection = { ...merchantExport, merchantViewIds: ["no-merchant", foreignId, cobaltId, cobaltId] };
    const selected = await generate(selection);
    expect(selected.recordCount).toBe(2);
    const noMerchantRow = { groupBy: "merchant", label: "No merchant", amount: "8.00", currency: "ZMW" };
    const cobaltRow = { groupBy: "merchant", label: cobalt, amount: "20.00", currency: "ZMW" };
    expect(merchantCsvRows(selected.content)).toEqual([
      { ...noMerchantRow, percent: "13.79" }, { ...cobaltRow, percent: "34.48" },
    ]);
    expect(read).toHaveBeenNthCalledWith(1, "synthetic-household", expect.objectContaining({
      userId: "synthetic-actor", scope: "mine", from, to, groupBy: "merchant", limit: 10, includeOther: false,
    }));

    const empty = await generate({ ...merchantExport, merchantViewIds: [] });
    expect(empty).toMatchObject({ recordCount: 0, content: "" });
    const legacy = await generate(merchantExport);
    expect(merchantCsvRows(legacy.content).map(row => row.label)).toEqual([juniper, cobalt, "No merchant", "Other"]);
    expect(read).toHaveBeenNthCalledWith(3, "synthetic-household", expect.objectContaining({ limit: 200, includeOther: true }));

    const filtered = await generate({ ...selection, merchantViewPercentBase: "selected" });
    expect(merchantCsvRows(filtered.content)).toEqual([
      { ...noMerchantRow, percent: "28.57" }, { ...cobaltRow, percent: "71.43" },
    ]);
    const filteredEmpty = await generate({ ...merchantExport, merchantViewIds: [], merchantViewPercentBase: "selected" });
    expect(filteredEmpty).toMatchObject({ recordCount: 0, content: "" });

    read.mockResolvedValue({
      ...zeroNetBreakdown,
      items: [...zeroNetBreakdown.items, { ...noMerchant, value: { amount: "0.00", currency: "ZMW" }, percent: 0 }],
    });
    const zeroSelection = { ...merchantExport, merchantViewIds: [juniperId, cobaltId, "no-merchant"] };
    for (const body of [zeroSelection, { ...zeroSelection, merchantViewPercentBase: "selected" as const }]) {
      const zero = await generate(body);
      expect(merchantCsvRows(zero.content).map(row => [row.label, row.amount, row.percent])).toEqual([
        [juniper, "12.50", "0"], [cobalt, "-12.50", "0"], ["No merchant", "0.00", "0"],
      ]);
    }
  } finally {
    read.mockRestore();
  }
});

it("validates the merchant view row identities and limit without narrowing legacy spending exports", () => {
  const selected = { ...merchantExport, merchantViewIds: [juniperId, "no-merchant"] };
  expect(exportReportSchema.safeParse(selected).success).toBe(true);
  expect(exportReportSchema.safeParse({ ...selected, merchantViewPercentBase: "selected" }).success).toBe(true);
  for (const patch of [
    { reportType: "cashflow" }, { groupBy: "category" }, { limit: undefined }, { limit: "100" },
    { merchantViewIds: [juniper] }, { merchantViewIds: ["other"] },
    { merchantViewIds: Array<string>(11).fill(juniperId) },
    { merchantViewPercentBase: "unvalidated" },
    { merchantViewIds: undefined, merchantViewPercentBase: "selected" },
  ]) {
    expect(exportReportSchema.safeParse({ ...selected, ...patch }).success).toBe(false);
  }
  expect(exportReportSchema.safeParse({ ...merchantExport, limit: "100" }).success).toBe(true);
});
