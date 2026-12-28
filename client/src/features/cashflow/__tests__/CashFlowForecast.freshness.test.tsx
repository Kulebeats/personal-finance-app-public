import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ReportsCashflowResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { formatCurrency } from "@/lib/money";
import { protectedFetch } from "@/lib/protected-fetch";
import { ForecastTab } from "../components/ForecastTab";
import type { CashFlowFiltersState } from "../types";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/components/ui/chart", async importOriginal => ({
  ...(await importOriginal<typeof import("@/components/ui/chart")>()),
  ChartContainer: () => <div data-testid="forecast-chart" />,
}));

const filters: CashFlowFiltersState = {
  from: "2026-01-01", to: "2026-01-31", interval: "month", scope: "household",
  includePending: false, includeTransfers: false, includeForecast: false, forecastMonths: 3,
};
const queryKey = reportKeys.cashflow({ ...filters, includeForecast: true, timezone: "Africa/Lusaka" });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const fetchReport = vi.mocked(protectedFetch);

function projection(amount: string, dataSourcesUsed: ("recurring" | "budgets" | "averages")[]): ReportsCashflowResponse {
  const money = { amount, currency: "ZMW" };
  const zero = { amount: "0.00", currency: "ZMW" };
  return {
    range: { from: filters.from, to: filters.to, interval: "month", baseCurrency: "ZMW" },
    totals: { income: zero, expenses: zero, savings: zero, debt: zero, savingsRate: 0 },
    series: [{
      periodStart: "2026-02-01", periodEnd: "2026-02-28", label: "Feb", isForecast: true,
      income: money, expenses: zero, savings: money, debt: zero, savingsRate: 100,
    }],
    metadata: {
      currencyMode: "household", baseCurrency: "ZMW", generatedAt: "2026-01-31T00:00:00Z",
      forecastConfig: { enabled: true, horizonMonths: 3, dataSourcesUsed },
    },
  };
}

/** Text queries collapse the page's non-breaking space, so the expected text must too. */
function shownAmount(amount: number) {
  return formatCurrency(amount, "ZMW").replace(/\s+/g, " ");
}

function expectProjectionWithheld() {
  expect(screen.queryByTestId("forecast-chart")).not.toBeInTheDocument();
  expect(screen.queryByText("Avg. Monthly Income")).not.toBeInTheDocument();
  expect(screen.queryByText("Projected Savings Rate")).not.toBeInTheDocument();
  expect(screen.queryByText(/confidence$/i)).not.toBeInTheDocument();
  expect(screen.queryByText("Based on:")).not.toBeInTheDocument();
}

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
});

it.each([
  [undefined, null],
  [1, "1 recurring item isn't in this forecast because its currency isn't confirmed."],
  [2, "2 recurring items aren't in this forecast because their currency isn't confirmed."],
])("says how many recurring items the forecast leaves out (%s)", async (count, text) => {
  const report = projection("123.45", ["recurring"]);
  report.metadata!.forecastConfig!.unconfirmedRecurringCount = count;
  fetchReport.mockResolvedValueOnce(Response.json({ success: true, data: report }));

  render(<QueryClientProvider client={client}><ForecastTab filters={filters} /></QueryClientProvider>);
  expect(await screen.findByTestId("forecast-chart")).toBeInTheDocument();
  if (text === null) {
    expect(screen.queryByText(/currency isn't confirmed/)).not.toBeInTheDocument();
  } else {
    expect(screen.getByText(new RegExp(text))).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit in Recurring to confirm" })).toHaveAttribute("href", "/recurring");
  }
});

it.each(["FINANCIAL_DATA_UNAVAILABLE", "MISSING_FX_RATE"])(
  "withholds a previous forecast through %s and displays the successful same-key retry",
  async code => {
    const user = userEvent.setup();
    const refused = Promise.withResolvers<Response>();
    const retried = Promise.withResolvers<Response>();
    const previous = projection("123.45", ["recurring", "budgets"]);
    fetchReport
      .mockResolvedValueOnce(Response.json({ success: true, data: previous }))
      .mockReturnValueOnce(refused.promise)
      .mockReturnValueOnce(retried.promise);

    render(<QueryClientProvider client={client}><ForecastTab filters={filters} /></QueryClientProvider>);
    expect(await screen.findByText("High Confidence")).toBeInTheDocument();
    expect(screen.getByTestId("forecast-chart")).toBeInTheDocument();
    expect(screen.getByText("Based on:")).toBeInTheDocument();
    const previousAmount = shownAmount(123.45);
    expect(screen.getAllByText(previousAmount)).toHaveLength(2);
    expect(client.getQueryData(queryKey)).toEqual(previous);

    act(() => {
      void client.refetchQueries({ queryKey, exact: true });
    });
    try {
      await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
      await waitFor(expectProjectionWithheld);
    } finally {
      await act(async () => refused.resolve(Response.json({
        success: false,
        error: { code, message: "Forecast input unavailable" },
      }, { status: 422 })));
    }
    expect(await screen.findByText("Failed to load forecast")).toBeInTheDocument();
    expect(client.getQueryState(queryKey)?.error).toMatchObject({ status: 422, code });
    expectProjectionWithheld();

    await user.click(screen.getByRole("button", { name: "Try Again" }));
    try {
      await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(3));
      expectProjectionWithheld();
    } finally {
      await act(async () => retried.resolve(Response.json({
        success: true,
        data: projection("234.56", ["budgets"]),
      })));
    }
    expect(await screen.findByText("Medium Confidence")).toBeInTheDocument();
    expect(screen.getByTestId("forecast-chart")).toBeInTheDocument();
    expect(screen.getByText("Based on:")).toBeInTheDocument();
    expect(screen.getAllByText(shownAmount(234.56))).toHaveLength(2);
    expect(screen.queryByText(previousAmount)).not.toBeInTheDocument();
    expect(screen.queryByText("Failed to load forecast")).not.toBeInTheDocument();

    const urls = fetchReport.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual([urls[0], urls[0], urls[0]]);
    const url = new URL(urls[0], "https://example.test");
    expect(url.pathname).toBe("/api/reports/cashflow");
    expect(url.searchParams.get("includeForecast")).toBe("true");
    expect(url.searchParams.get("forecastMonths")).toBe("3");
  },
);
