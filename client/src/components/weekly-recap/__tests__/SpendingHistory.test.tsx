/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { MoneyDto } from "@shared/money";
import type { NetWorthData } from "@shared/weekly-recap";
import WeeklyRecapHistory from "../WeeklyRecapHistory";

const fetchHistory = vi.hoisted(() => vi.fn());
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: fetchHistory }));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({
    data: { theme: "light", currency: "USD", numberFormat: "US" },
    isLoading: false,
  }),
}));

const capturedWorth: NetWorthData = {
  status: "partial",
  currency: "GBP",
  current: 900,
  currentMoney: { amount: "900.00", currency: "GBP" },
  asOf: "2026-10-31",
  previous: null,
  change: null,
  changePercent: null,
  trend: null,
  series: [],
};

beforeEach(() => { fetchHistory.mockReset(); });

async function selectHistoryWeek(spending: {
  spending: number | null;
  spendingMoney?: MoneyDto | null;
  spendingUnavailableReason?: "MISSING_FX_RATE";
}, netWorth = capturedWorth) {
  fetchHistory.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      success: true,
      data: {
        history: [{
          weekStart: "2026-10-25",
          weekEnd: "2026-10-31",
          summary: { netWorth, ...spending },
        }],
      },
    }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><WeeklyRecapHistory /></SettingsProvider>
    </QueryClientProvider>,
  );

  const week = await screen.findByText("Oct 25 - Oct 31");
  expect(screen.getByRole("heading", { name: "Weekly Recap History" })).toBeInTheDocument();
  if (netWorth === capturedWorth) expect(screen.getByText(/GBP.*900|900.*GBP/)).toBeInTheDocument();
  expect(fetchHistory).toHaveBeenCalledWith("/api/weekly-recap/history", expect.objectContaining({ credentials: "include" }));
  const summary = screen.getByText("Spending", { exact: true }).nextElementSibling;
  expect(summary).toBeInTheDocument();

  fireEvent.click(week);
  expect(screen.getByText("Week Details")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Close Details" })).toBeInTheDocument();
  const detail = screen.getByText("Total Spending", { exact: true }).nextElementSibling;
  expect(detail).toBeInTheDocument();
  return { summary, detail };
}

it("shows exact spending in ZAR in both the history list and selected week", async () => {
  const { summary, detail } = await selectHistoryWeek({
    spending: 92_500_000_000_000.05,
    spendingMoney: { amount: "92500000000000.04", currency: "ZAR" },
  });

  const exactSpending = /^(?:R|ZAR)\s*92,500,000,000,000\.04$/;
  expect.soft(summary, "history summary spending").toHaveTextContent(exactSpending);
  expect.soft(detail, "selected week spending").toHaveTextContent(exactSpending);
});

it("shows a legacy numeric-only spending amount as unavailable in both views", async () => {
  const { summary, detail } = await selectHistoryWeek({ spending: 12.34 });

  expect.soft(summary, "legacy history summary spending").toHaveTextContent(/^Amount unavailable$/);
  expect.soft(detail, "legacy selected week spending").toHaveTextContent(/^Amount unavailable$/);
});

it("shows a very large net worth to the exact cent in both history views", async () => {
  await selectHistoryWeek({ spending: null }, {
    ...capturedWorth, current: 92_500_000_000_000.05, currentMoney: { amount: "92500000000000.04", currency: "GBP" },
  });

  expect(screen.getAllByText(/GBP\s*92,500,000,000,000\.04/)).toHaveLength(2);
});

it("explains missing exchange rates in both history views", async () => {
  const { summary, detail } = await selectHistoryWeek({
    spending: null,
    spendingMoney: null,
    spendingUnavailableReason: "MISSING_FX_RATE",
  });

  expect.soft(summary).toHaveTextContent(/^Amount unavailable \(missing exchange rate\)$/);
  expect.soft(detail).toHaveTextContent(/^Amount unavailable \(missing exchange rate\)$/);
});
