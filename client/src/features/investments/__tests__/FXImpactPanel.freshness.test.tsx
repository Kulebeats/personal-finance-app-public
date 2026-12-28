/**
 * C3-23: when the server refuses FX attribution after an earlier success, the
 * figures still in the query cache are withheld until a read succeeds again.
 */
import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { investmentKeys } from "@/hooks/investments/keys";
import type { AttributionResult } from "@/hooks/useInvestments";
import { protectedFetch } from "@/lib/protected-fetch";
import { FXImpactPanel } from "../components/FXImpactPanel";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "ZMW", numberFormat: "US" } }),
}));
vi.mock("../components/FXHistoryChart", () => ({ FXHistoryChart: () => null }));
vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PieChart: () => null, Pie: () => null, Cell: () => null, Tooltip: () => null, Legend: () => null,
}));

const queryKey = investmentKeys.fxAttribution();
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const gain = (amount: string): AttributionResult[] => [{
  holdingId: "h-1", securityName: "Acme Corp", symbol: "ACME", currency: "USD",
  currentValue: zmw("1150.00"), costBasis: zmw("1000.00"), totalGain: zmw(amount), assetReturn: zmw("100.00"),
  fxReturn: zmw("50.00"), totalReturnPercent: 15, assetReturnPercent: 10, fxReturnPercent: 5,
}];

afterEach(() => {
  cleanup();
  client.clear();
  vi.mocked(protectedFetch).mockReset();
});

it("withholds an earlier gain after a 422 refetch and shows the next successful read", async () => {
  let attribution = () => Response.json(gain("150.00"));
  vi.mocked(protectedFetch).mockImplementation(async url =>
    String(url).endsWith("/analytics/fx-attribution") ? attribution() : Response.json({ data: [] }));

  render(<QueryClientProvider client={client}><FXImpactPanel /></QueryClientProvider>);
  expect(await screen.findAllByText("K150.00")).toHaveLength(2);

  attribution = () => Response.json(
    { success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE", message: "Synthetic refusal" } }, { status: 422 });
  await act(async () => { await client.refetchQueries({ queryKey, exact: true }); });

  expect(await screen.findByRole("alert")).toHaveTextContent("Some figures this needs can't be loaded right now.");
  expect(client.getQueryData(queryKey)).toEqual(gain("150.00"));
  expect(screen.queryByText("K150.00")).not.toBeInTheDocument();
  expect(screen.queryByText("Acme Corp")).not.toBeInTheDocument();
  expect(screen.queryByText("Currency Exposure")).not.toBeInTheDocument();

  attribution = () => Response.json(gain("175.00"));
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findAllByText("K175.00")).toHaveLength(2);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
