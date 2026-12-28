/** NEW-13: the trend chart plots the rates inside the server's reply and says so when there are none. */
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useFXHistorical } from "@/hooks/useInvestments";
import { protectedFetch } from "@/lib/protected-fetch";
import { FXHistoryChart } from "../components/FXHistoryChart";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AreaChart: ({ data }: { data: unknown }) => <output aria-label="plotted">{JSON.stringify(data)}</output>,
  Area: () => null, XAxis: () => null, YAxis: () => null, CartesianGrid: () => null, Tooltip: () => null,
}));

const clients: QueryClient[] = [];
function Trend() {
  const { data, isLoading, isError } = useFXHistorical("USD", "ZMW", 30);
  return <FXHistoryChart data={data} isLoading={isLoading} isError={isError} />;
}
function mount(reply: Response) {
  vi.mocked(protectedFetch).mockResolvedValue(reply);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(<QueryClientProvider client={client}><Trend /></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.mocked(protectedFetch).mockReset();
});

it("plots the recorded rates", async () => {
  const history = [{ date: "2026-12-01", rate: 26.5 }, { date: "2026-12-02", rate: 26.75 }];
  mount(Response.json({ success: true, data: history }));
  expect(await screen.findByLabelText("plotted")).toHaveTextContent(JSON.stringify(history));
});

it("says when no rate is recorded, and when the history cannot be read", async () => {
  mount(Response.json({ success: true, data: [] }));
  expect(await screen.findByText("No exchange rates are recorded yet.")).toBeInTheDocument();
  cleanup();
  mount(Response.json({ success: false, error: { code: "INTERNAL_ERROR", message: "Synthetic" } }, { status: 500 }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The exchange rate history could not be loaded.");
});
