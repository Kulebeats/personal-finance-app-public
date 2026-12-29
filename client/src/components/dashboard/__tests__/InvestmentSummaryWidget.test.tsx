import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { investmentKeys } from "@/hooks/investments/keys";
import type { PortfolioSummary } from "@/hooks/investments/types";
import InvestmentSummaryWidget from "../InvestmentSummaryWidget";

const summaryPath = "/api/investments/portfolio/summary";
const summaryKey = investmentKeys.portfolioSummary();
const money = (amount: string) => ({ amount, currency: "USD" });
const holdings: PortfolioSummary = {
  holdingsCount: 1,
  totalValue: money("125.00"),
  totalCostBasis: money("100.00"),
  totalGainLoss: money("25.00"),
  totalGainLossPercent: 25,
  byType: { stock: money("125.00") },
  tbillsValue: money("0.00"),
  pensionValue: money("0.00"),
  totalIncludingAlternatives: money("125.00"),
};

const envelope = (data: PortfolioSummary) => ({ success: true, data, meta: { baseCurrency: "USD" } });
const diagnostic = "Private synthetic portfolio diagnostic";
const refused = (status: 403 | 503) => Response.json({ success: false, error: {
  code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: diagnostic,
} }, { status });

let client: QueryClient | undefined;
let rootClassName: string;

function setup(data = holdings) {
  rootClassName = document.documentElement.className;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const summary = vi.fn(async (_method: string, _path: string) => Response.json(envelope(data)));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (url.pathname === summaryPath) return summary(method, url.pathname + url.search);
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: {
        settings: { userId: "synthetic-investor", currency: "ZMW", numberFormat: "EU", theme: "light" },
      } });
    }
    throw new Error(`Unexpected test request ${method} ${url.pathname}`);
  }));
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><InvestmentSummaryWidget /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { queryClient, show, summary, user: userEvent.setup() };
}

afterEach(() => {
  cleanup();
  client?.clear();
  document.documentElement.className = rootClassName;
  vi.unstubAllGlobals();
});

it.each([
  { direction: "gain", gain: "90071992547409.93", basis: "90071992547409.93", percent: 100,
    displayedGain: "+$90.071.992.547.409,93", displayedPercent: "(100,00%)" },
  { direction: "loss", gain: "-90071992547409.93", basis: "270215977642229.79", percent: -33.333333333333336,
    displayedGain: "-$90.071.992.547.409,93", displayedPercent: "(-33,33%)" },
])("preserves the exact USD value and $direction above the safe integer range in cents", async ({
  gain, basis, percent, displayedGain, displayedPercent,
}) => {
  const total = money("180143985094819.86");
  const { show } = setup({ ...holdings, totalValue: total, totalCostBasis: money(basis), totalGainLoss: money(gain),
    totalGainLossPercent: percent, byType: { stock: total }, totalIncludingAlternatives: total });
  const { container } = show();

  expect(await screen.findByText("$180.143.985.094.819,86", { exact: true })).toBeVisible();
  expect(screen.getByText(displayedGain, { exact: true })).toBeVisible();
  expect(screen.getByText(displayedPercent, { exact: true })).toBeVisible();
  expect(screen.getByText("Current holdings value")).toBeVisible();
  expect(screen.getByText("Gain/loss vs. cost basis")).toBeVisible();
  expect(container).not.toHaveTextContent(/all[ -]time/i);
});

it("shows current value when the cost basis and gain are unavailable", async () => {
  const { show } = setup({ ...holdings, totalCostBasis: null, totalGainLoss: null, totalGainLossPercent: null });
  const { container } = show();

  expect(await screen.findByText("$125,00", { exact: true })).toBeVisible();
  expect(screen.getByText("Gain/loss unavailable")).toBeVisible();
  expect(container).not.toHaveTextContent(/\$0,00|%/);
});

it("shows a confirmed zero gain when the cost basis is known", async () => {
  const { show } = setup({ ...holdings, totalCostBasis: holdings.totalValue,
    totalGainLoss: money("0.00"), totalGainLossPercent: 0 });
  show();

  expect(await screen.findByText("$125,00", { exact: true })).toBeVisible();
  expect(screen.getByText("$0,00", { exact: true })).toBeVisible();
  expect(screen.getByText("(0,00%)", { exact: true })).toBeVisible();
  expect(screen.getByText("1 holding")).toBeVisible();
  expect(screen.queryByText("Gain/loss unavailable")).not.toBeInTheDocument();
  expect(screen.queryByText(/^No holdings\.?$/i)).not.toBeInTheDocument();
});

it("shows the known absolute gain without a percentage when the cost basis is zero", async () => {
  const { show } = setup({ ...holdings, totalCostBasis: money("0.00"),
    totalGainLoss: money("125.00"), totalGainLossPercent: 0 });
  const { container } = show();

  expect(await screen.findByText("$125,00", { exact: true })).toBeVisible();
  expect(screen.getByText("+$125,00", { exact: true })).toBeVisible();
  expect(container).not.toHaveTextContent(/%|Gain\/loss unavailable/);
});

it("reports no holdings separately from the household's Treasury bills and pensions", async () => {
  const zero = money("0.00");
  const { show } = setup({
    holdingsCount: 0, totalValue: zero, totalCostBasis: zero, totalGainLoss: zero, totalGainLossPercent: 0, byType: {},
    tbillsValue: money("1000.00"), pensionValue: money("2000.00"), totalIncludingAlternatives: money("3000.00"),
  });
  const { container } = show();

  expect(await screen.findByText(/^No holdings\.?$/i)).toBeVisible();
  expect(container).not.toHaveTextContent(/no active investments|\$(?:1|2|3)\.000,00/i);
  expect(screen.getByRole("link")).toHaveAttribute("href", "/investments");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

const request = ["GET", summaryPath];
const retryButton = () => within(screen.getByRole("alert")).getByRole("button", { name: /retry|try again/i });

it("recovers from a failed initial read with one explicit summary GET and safe copy", async () => {
  const { show, summary, user } = setup();
  summary.mockResolvedValueOnce(refused(503));
  const { container } = show();

  expect(await screen.findByRole("alert")).toBeVisible();
  expect(container).not.toHaveTextContent(diagnostic);
  expect(container).not.toHaveTextContent(/no holdings/i);
  expect(summary.mock.calls).toEqual([request]);
  await user.click(retryButton());

  expect(await screen.findByText("$125,00", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(summary.mock.calls).toEqual([request, request]);
});

it("withholds a cached value and gain after a background refusal until Retry confirms new data", async () => {
  const { queryClient, show, summary, user } = setup();
  const { container } = show();
  expect(await screen.findByText("$125,00", { exact: true })).toBeVisible();
  expect(container).toHaveTextContent("$25,00");

  summary.mockResolvedValueOnce(refused(403));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: summaryKey, exact: true }); });
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(queryClient.getQueryData(summaryKey)).toEqual(envelope(holdings));
  expect(container).not.toHaveTextContent(/\$125,00|\$25,00|no holdings/i);
  expect(container).not.toHaveTextContent(diagnostic);
  expect(summary.mock.calls).toEqual([request, request]);

  const recovery = Promise.withResolvers<Response>();
  summary.mockReturnValueOnce(recovery.promise);
  await user.click(retryButton());
  await waitFor(() => expect(summary.mock.calls).toEqual([request, request, request]));
  expect(container).not.toHaveTextContent(/\$125,00|\$25,00/);

  const totalValue = money("147.42");
  await act(async () => recovery.resolve(Response.json(envelope({ ...holdings, totalValue,
    totalGainLoss: money("47.42"), totalGainLossPercent: 47.42, byType: { stock: totalValue },
    totalIncludingAlternatives: totalValue }))));
  expect(await screen.findByText("$147,42", { exact: true })).toBeVisible();
  expect(container).toHaveTextContent("$47,42");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(summary.mock.calls).toEqual([request, request, request]);
});

it.each([
  { invalid: "failing envelope with plausible data", body: { ...envelope(holdings), success: false } },
  { invalid: "invalid decimal amount", body: envelope({ ...holdings, totalValue: money("125.00invalid") }) },
  { invalid: "blank value currency", body: envelope({ ...holdings, totalValue: { amount: "125.00", currency: "" } }) },
  { invalid: "base metadata currency different from the value", body: {
    ...envelope(holdings), meta: { baseCurrency: "ZMW" },
  } },
  { invalid: "cost basis currency different from the value", body: envelope({
    ...holdings, totalCostBasis: { amount: "100.00", currency: "ZMW" },
  }) },
  { invalid: "gain currency different from the value", body: envelope({
    ...holdings, totalGainLoss: { amount: "25.00", currency: "ZMW" },
  }) },
])("withholds an HTTP 200 summary with $invalid and permits recovery", async ({ body }) => {
  const { show, summary, user } = setup();
  summary.mockResolvedValueOnce(Response.json(body));
  const { container } = show();

  expect(await screen.findByRole("alert")).toBeVisible();
  expect(container).not.toHaveTextContent(/125|25,00|no holdings|NaN/i);
  await user.click(retryButton());

  expect(await screen.findByText("$125,00", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(summary.mock.calls).toEqual([request, request]);
});
