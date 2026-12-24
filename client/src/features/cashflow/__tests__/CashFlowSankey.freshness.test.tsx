import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ReportsCashflowResponse, ReportsSankeyResponse } from "@shared/reports";
import { protectedFetch } from "@/lib/protected-fetch";
import { CashFlowChart } from "../components/CashFlowChart";
import { CashFlowTable } from "../components/CashFlowTable";
import { useCashFlowData } from "../hooks/useCashFlowData";
import type { CashFlowFiltersState } from "../types";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("../components/CashFlowSankey", () => ({
  default: ({ data }: { data: ReportsSankeyResponse["sankey"] }) =>
    <div aria-label="Rendered Sankey">{data.nodes.map(node => node.label).join(", ")}</div>,
}));

const filters: CashFlowFiltersState = {
  from: "2026-01-01", to: "2026-01-31", interval: "month", scope: "household",
  includePending: false, includeTransfers: false, includeForecast: false, forecastMonths: 3,
};
const money = { amount: "20.00", currency: "ZMW" };
const totals = { income: money, expenses: money, savings: money, debt: money, savingsRate: 50 };
const table: ReportsCashflowResponse = {
  range: { from: filters.from, to: filters.to, interval: filters.interval, baseCurrency: "ZMW" },
  series: [{ periodStart: filters.from, periodEnd: filters.to, label: "Jan", ...totals }],
  totals,
};
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function graph(label: string, range = table.range): ReportsSankeyResponse {
  return {
    range,
    mode: "income_to_expense_groups", totals,
    sankey: { nodes: [{ id: label, label }], links: [] },
    generatedAt: "2026-01-31T00:00:00Z",
  };
}

function StandaloneCashFlow({ range }: { range: CashFlowFiltersState }) {
  const data = useCashFlowData(range, "sankey");
  return <>
    <CashFlowChart view="sankey" {...data} totals={data.totals ?? undefined} />
    <CashFlowTable
      data={data.cashflowData}
      isLoading={data.tableIsLoading}
      error={data.tableError}
      formatCurrency={value => String(value)}
    />
  </>;
}

afterEach(() => {
  cleanup();
  client.clear();
  focusManager.setFocused(undefined);
  vi.mocked(protectedFetch).mockReset();
});

it("clears the diagram during a focus refresh, keeps the independent table on refusal, and takes a new date range", async () => {
  const user = userEvent.setup();
  const fetchReport = vi.mocked(protectedFetch);
  const refused = Promise.withResolvers<Response>();
  const february = Promise.withResolvers<Response>();
  let janRequests = 0;
  fetchReport.mockImplementation(async input => {
    const url = new URL(String(input), "https://example.test");
    if (url.pathname === "/api/reports/cashflow") return Response.json({ success: true, data: table });
    expect(url.pathname).toBe("/api/reports/sankey");
    expect(url.searchParams.get("timezone")).toBe("Africa/Lusaka");
    if (url.searchParams.get("from") === "2026-02-01") return february.promise;
    janRequests += 1;
    if (janRequests === 2) return refused.promise;
    return Response.json({ success: true, data: graph(janRequests === 1 ? "Previous owner" : "Current owner") });
  });
  const view = (range: CashFlowFiltersState) => (
    <QueryClientProvider client={client}><StandaloneCashFlow range={range} /></QueryClientProvider>
  );
  const { rerender } = render(view(filters));
  expect(await screen.findByText("Previous owner")).toBeInTheDocument();
  const cashFlowTable = await screen.findByRole("table");
  expect(cashFlowTable).toBeInTheDocument();

  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await waitFor(() => expect(janRequests).toBe(2));
  expect(screen.queryByText("Previous owner")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Loading chart data")).toBeInTheDocument();
  expect(cashFlowTable).toBeInTheDocument();
  await act(async () => refused.resolve(Response.json({
    success: false, error: { code: "MISSING_FX_RATE", message: "Rate unavailable" },
  }, { status: 422 })));
  await screen.findByText("Failed to load data");
  expect(screen.queryByLabelText("Rendered Sankey")).not.toBeInTheDocument();
  expect(cashFlowTable).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Try Again" }));
  expect(await screen.findByText("Current owner")).toBeInTheDocument();

  const nextRange = { ...filters, from: "2026-02-01", to: "2026-02-28" };
  rerender(view(nextRange));
  expect(screen.queryByText("Current owner")).not.toBeInTheDocument();
  await waitFor(() => expect(fetchReport).toHaveBeenCalledWith(
    expect.stringMatching(/\/api\/reports\/sankey\?from=2026-02-01&to=2026-02-28/),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  ));
  await act(async () => february.resolve(Response.json({
    success: true, data: graph("February owner", { ...table.range, from: nextRange.from, to: nextRange.to }),
  })));
  expect(await screen.findByText("February owner")).toBeInTheDocument();
});
