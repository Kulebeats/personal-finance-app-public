import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReportsCashflowResponse, ReportsSankeyResponse } from "@shared/reports";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import CashFlowSankey from "../components/CashFlowSankey";
import { useCashFlowData } from "../hooks/useCashFlowData";
import type { CashFlowFiltersState } from "../types";

vi.mock("@nivo/sankey", async importOriginal => {
  const nivo = await importOriginal<typeof import("@nivo/sankey")>();
  return {
    ...nivo,
    ResponsiveSankey: (props: Omit<ComponentProps<typeof nivo.Sankey>, "width" | "height">) => (
      <nivo.Sankey {...props} width={600} height={400} animate={false} />
    ),
  };
});

const subject = "11111111-1111-4111-8111-111111111111";
const household = "22222222-2222-4222-8222-222222222222";
const range = { from: "2026-01-01", to: "2026-01-31", baseCurrency: "USD" };
const filters: CashFlowFiltersState = {
  from: range.from, to: range.to, interval: "month", scope: "household",
  includePending: false, includeTransfers: false, includeForecast: false, forecastMonths: 3,
};
const source = "synthetic:income";
const target = "categoryGroup:33333333-3333-4333-8333-333333333333";
const nodes: ReportsSankeyResponse["sankey"]["nodes"] = [
  { id: source, label: "Income", nodeColor: "#4CAF50", entityType: "synthetic", entityId: "income" },
  { id: target, label: "Rent", nodeColor: "#9E9E9E", entityType: "categoryGroup", entityId: target.split(":")[1] },
];
const initialAmount = "90071992547409.93";
const revisedAmount = "90071992547409.94";
const usd = (amount: string) => ({ amount, currency: "USD" });
const json = (data: unknown) => Response.json({ success: true, data });

function graph(amount: string): ReportsSankeyResponse {
  const value = usd(amount);
  return {
    range, mode: "income_to_expense_groups",
    totals: { income: value, expenses: value, savings: usd("0.00") },
    sankey: { nodes, links: [{ source, target, value }] },
  };
}

function StandaloneDiagram() {
  const { sankeyChartData, sankeyData } = useCashFlowData(filters, "sankey");
  return (
    <div data-testid="standalone-sankey" data-report-amount={sankeyData?.sankey.links[0]?.value.amount}>
      {sankeyChartData.links.length > 0 && <CashFlowSankey data={sankeyChartData} />}
    </div>
  );
}

function linkPath(container: HTMLElement) {
  // The real Nivo Sankey fills each link path with a gradient. This fixture has one link.
  const paths = container.querySelectorAll<SVGPathElement>('svg path[fill^="url("]');
  expect(paths).toHaveLength(1);
  return paths[0];
}

it("shows the signed Sankey link's exact USD cents again after a read changes only the cents", async () => {
  expect(Number(initialAmount)).toBe(Number(revisedAmount));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let responseAmount = initialAmount;
  const readGraph = vi.fn((init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    expect(init?.credentials).toBe("include");
    expect(headers.get("x-capital-subject")).toBe(subject);
    expect(headers.get("x-capital-household")).toBe(household);
    return json(graph(responseAmount));
  });
  const cashflow: ReportsCashflowResponse = {
    range: { ...range, interval: "month" }, series: [],
    totals: { ...graph(initialAmount).totals, debt: usd("0.00"), savingsRate: 0 },
  };

  activateOperationLifetime(createOperationLifetime({ subject, household }));
  try {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
      if (url.pathname === "/api/settings/display") {
        return json({ settings: { userId: subject, currency: "ZMW", timezone: "Africa/Lusaka", theme: "light" } });
      }
      if (url.pathname === "/api/reports/cashflow") return json(cashflow);
      if (url.pathname === "/api/reports/sankey") return readGraph(init);
      throw new Error(`Unexpected read of ${url.pathname}`);
    });
    const { container } = render(
      <QueryClientProvider client={client}>
        <SettingsProvider><StandaloneDiagram /></SettingsProvider>
      </QueryClientProvider>,
    );
    await screen.findByText("Rent");
    await waitFor(() => {
      expect(screen.getByTestId("standalone-sankey")).toHaveAttribute("data-report-amount", initialAmount);
    });
    const initialLink = linkPath(container);
    const geometry = initialLink.getAttribute("d");
    expect(geometry).toBeTruthy();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.mouseEnter(initialLink);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Income");
    expect(tooltip).toHaveTextContent("Rent");
    expect.soft(tooltip).toHaveTextContent(/(?:US\$|\$|USD)\s*90,071,992,547,409\.93\b/);
    fireEvent.mouseLeave(initialLink);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    responseAmount = revisedAmount;
    await act(async () => client.invalidateQueries({ queryKey: ["reports", "sankey"] }));
    await screen.findByText("Rent");
    await waitFor(() => {
      expect(screen.getByTestId("standalone-sankey")).toHaveAttribute("data-report-amount", revisedAmount);
    });
    const revisedLink = linkPath(container);
    expect(revisedLink).toHaveAttribute("d", geometry);
    fireEvent.mouseEnter(revisedLink);
    const revisedTooltip = await screen.findByRole("tooltip");
    expect(revisedTooltip).toHaveTextContent(/(?:US\$|\$|USD)\s*90,071,992,547,409\.94\b/);
    expect(revisedTooltip).not.toHaveTextContent("90,071,992,547,409.93");
    expect(readGraph).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
    client.clear();
    retireOperationLifetime();
    setCalendarTimeZone(null);
    vi.unstubAllGlobals();
  }
});
