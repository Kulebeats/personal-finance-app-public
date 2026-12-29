import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import Investments from "@/pages/Investments";

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ status: null, lifetime: null }) }));
// Keep the allocation labels and amounts real. Recharts needs browser dimensions for its pie.
vi.mock("recharts", async importOriginal => ({
  ...await importOriginal<typeof import("recharts")>(),
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PieChart: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pie: () => null,
  Tooltip: () => null,
}));

type Unit = "USD" | "ZMW";
type Valuation = { value: string; basis?: string | null; gain: string | null; percent: number | null };
type Position = {
  symbol: string; type: "stock" | "bond"; native: Unit; price: string; quantity: string; storedBasis: string | null;
};
type HoldingResponse = Omit<ReturnType<typeof holding>, "currentValue"> & {
  currentValue: { amount: string; currency?: Unit };
};
type Snapshot = { holdings: HoldingResponse[]; summary: ReturnType<typeof summary> };

const positions: Position[] = [
  { symbol: "EXACT", type: "stock", native: "USD", price: "10000.0000", quantity: "9907199254.74099300",
    storedBasis: "9000000000000.00" },
  { symbol: "NATIVE", type: "stock", native: "ZMW", price: "0.0625", quantity: "9.60000000", storedBasis: "0.60" },
  { symbol: "BOND", type: "bond", native: "USD", price: "0.0030", quantity: "10.00000000", storedBasis: "0.03" },
];
const money = (amount: string, currency: Unit) => ({ amount, currency });
const nullableMoney = (amount: string | null | undefined, currency: Unit) =>
  amount == null ? amount : money(amount, currency);

function holding(unit: Unit, position: Position, valuation: Valuation) {
  const { symbol, native, price, type, quantity, storedBasis } = position;
  return {
    id: `holding-${symbol}`, accountId: "synthetic-custody", householdId: "synthetic-household", securityId: `security-${symbol}`,
    security: { id: `security-${symbol}`, symbol, name: `Synthetic ${symbol}`, type, currency: native, currentPrice: price,
      lastPriceUpdate: null, sector: null },
    quantity, costBasis: storedBasis, costBasisZmw: native === "ZMW" ? storedBasis : null,
    acquisitionFxRate: native === "USD" ? "20.0000" : null, acquiredDate: "2026-04-01",
    createdAt: "2026-04-01", updatedAt: "2026-04-01",
    currentValue: money(valuation.value, unit), costBasisBase: nullableMoney(valuation.basis, unit),
    gainLoss: nullableMoney(valuation.gain, unit), gainLossPercent: valuation.percent,
    fxRateUsed: unit === native ? 1 : unit === "USD" ? 0.05 : 20,
  };
}

function summary(unit: Unit, count: number, valuation: Valuation, groups: Record<string, string>) {
  return {
    holdingsCount: count, totalValue: money(valuation.value, unit), totalCostBasis: nullableMoney(valuation.basis, unit),
    totalGainLoss: nullableMoney(valuation.gain, unit), totalGainLossPercent: valuation.percent,
    byType: Object.fromEntries(Object.entries(groups).map(([type, amount]) => [type, money(amount, unit)])),
    tbillsValue: money("0.00", unit), pensionValue: money("0.00", unit), totalIncludingAlternatives: money(valuation.value, unit),
  };
}

// Independent server-shaped fixtures. The large row, stock group and all holdings end in different cents.
const exact = {
  USD: {
    holdings: [
      holding("USD", positions[0], { value: "99071992547409.93", basis: "9000000000000.00",
        gain: "90071992547409.93", percent: 1000.7999171934437 }),
      holding("USD", positions[1], { value: "0.03", basis: "0.03", gain: "0.00", percent: 0 }),
      holding("USD", positions[2], { value: "0.03", basis: "0.03", gain: "0.00", percent: 0 }),
    ],
    summary: summary("USD", 3, { value: "99071992547409.99", basis: "9000000000000.06",
      gain: "90071992547409.93", percent: 1000.799917193437 }, { stock: "99071992547409.96", bond: "0.03" }),
  },
  ZMW: {
    holdings: [
      holding("ZMW", positions[0], { value: "1981439850948198.60", basis: "180000000000000.00",
        gain: "1801439850948198.60", percent: 1000.7999171934437 }),
      holding("ZMW", positions[1], { value: "0.60", basis: "0.60", gain: "0.00", percent: 0 }),
      holding("ZMW", positions[2], { value: "0.60", basis: "0.60", gain: "0.00", percent: 0 }),
    ],
    summary: summary("ZMW", 3, { value: "1981439850948199.80", basis: "180000000000001.20",
      gain: "1801439850948198.60", percent: 1000.799917193437 }, { stock: "1981439850948199.20", bond: "0.60" }),
  },
} satisfies Record<Unit, Snapshot>;

const holdingsPath = "/api/investments/holdings";
const summaryPath = "/api/investments/portfolio/summary";
let client: QueryClient | undefined;

function setup(snapshots: Partial<Record<Unit, Snapshot>>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: {
        settings: { userId: "synthetic-investor", currency: "EUR", numberFormat: "EU" },
      } });
    }
    if (url.pathname === "/api/investments/analytics/performance") return Response.json([]);
    if (url.pathname === holdingsPath || url.pathname === summaryPath) {
      const unit = url.searchParams.get("baseCurrency");
      if (unit !== "ZMW" && unit !== "USD") throw new Error(`Unexpected valuation currency ${unit}`);
      const snapshot = snapshots[unit];
      if (!snapshot) throw new Error(`No fixture for ${unit}`);
      return Response.json({ success: true, data: url.pathname === holdingsPath ? snapshot.holdings : snapshot.summary,
        meta: { baseCurrency: unit } });
    }
    throw new Error(`Unexpected GET ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<QueryClientProvider client={queryClient}><Investments /></QueryClientProvider>);
  return { user: userEvent.setup(), fetcher };
}

afterEach(() => {
  cleanup();
  client?.clear();
  vi.unstubAllGlobals();
});

const header = () => screen.getByRole("heading", { name: "Investments" }).parentElement!;
const row = (symbol: RegExp) => within(within(screen.getByRole("table", { name: "Holdings" }))
  .getByRole("row", { name: symbol }));

it("keeps exact DTO amounts in the header, holding rows and allocation in the selected base", async () => {
  const { user, fetcher } = setup(exact);
  expect(await within(header()).findByText("K1.981.439.850.948.199,80", { exact: true })).toBeVisible();
  const kwacha = screen.getByRole("button", { name: "ZMW" });
  const dollars = screen.getByRole("button", { name: "USD" });
  expect(kwacha).toHaveAttribute("aria-pressed", "true");
  await user.click(dollars);

  expect(await within(header()).findByText("$99.071.992.547.409,99", { exact: true })).toBeVisible();
  expect(header()).toHaveTextContent(/\+\s*\$90\.071\.992\.547\.409,93(?:\s|\(|$)/);
  expect(dollars).toHaveAttribute("aria-pressed", "true");
  expect(kwacha).toHaveAttribute("aria-pressed", "false");
  await waitFor(() => expect(row(/\bEXACT\b/).getByRole("cell", { name: "$99.071.992.547.409,93" })).toBeVisible());
  expect(row(/\bNATIVE\b/).getByRole("cell", { name: "K0,0625" })).toBeVisible();
  expect(row(/\bNATIVE\b/).getByRole("cell", { name: "$0,03" })).toBeVisible();

  await user.click(screen.getByRole("tab", { name: "Allocation" }));
  const panel = within(screen.getByRole("tabpanel", { name: "Allocation" }));
  const breakdown = within(panel.getByRole("heading", { name: "Asset Class Breakdown" }).parentElement!);
  const stocks = within(breakdown.getByText("Stocks", { exact: true }).parentElement!.parentElement!);
  const bonds = within(breakdown.getByText("Bonds", { exact: true }).parentElement!.parentElement!);
  expect(stocks.getByText("$99.071.992.547.409,96", { exact: true })).toBeVisible();
  expect(bonds.getByText("$0,03", { exact: true })).toBeVisible();
  const allocationTotal = within(panel.getByText("Total Assets", { exact: true }).parentElement!);
  expect(allocationTotal.getByText("$99.071.992.547.409,99", { exact: true })).toBeVisible();

  const reads = fetcher.mock.calls.map(([input]) => String(input));
  for (const path of [holdingsPath, summaryPath]) {
    expect(reads).toContain(`${path}?baseCurrency=ZMW`);
    expect(reads).toContain(`${path}?baseCurrency=USD`);
  }
});

it.each([
  { problem: "missing", currency: undefined },
  { problem: "mixed", currency: "USD" as const },
])("withholds allocation when holding value currencies are $problem", async ({ currency }) => {
  const snapshot = exact.ZMW;
  const holdings = snapshot.holdings.map((item, index) => index === 1 ? {
    ...item, currentValue: { ...item.currentValue, currency },
  } : item);
  const { user } = setup({ ZMW: { ...snapshot, holdings } });
  const currentTotal = "K1.981.439.850.948.199,80";
  expect(await within(header()).findByText(currentTotal, { exact: true })).toBeVisible();
  const table = await screen.findByRole("table", { name: "Holdings" });
  expect(within(table).getByRole("row", { name: /\bEXACT\b/ })).toBeVisible();

  await user.click(screen.getByRole("tab", { name: "Allocation" }));
  const panel = within(screen.getByRole("tabpanel", { name: "Allocation" }));
  expect(await panel.findByRole("alert")).toHaveTextContent(/(?:portfolio valuation|allocation) unavailable/i);
  expect(panel.queryByRole("heading", { name: "Asset Class Breakdown" })).not.toBeInTheDocument();
  expect(panel.queryByText("Total Assets", { exact: true })).not.toBeInTheDocument();
  expect(panel.queryByText(currentTotal, { exact: true })).not.toBeInTheDocument();
  expect(panel.queryByText(/add holdings to see allocation/i)).not.toBeInTheDocument();
  expect(within(header()).getByText(currentTotal, { exact: true })).toBeVisible();
});

it.each([
  { basisState: "recorded zero basis", basis: "0.00", gain: "125.00", percent: 0,
    displayedGain: /\+\s*K125,00/, displayedPercent: null, moversMessage: "Returns unavailable" },
  { basisState: "zero gain on nonzero basis", basis: "125.00", gain: "0.00", percent: 0,
    displayedGain: /K0,00/, displayedPercent: "0.0%", moversMessage: "No significant movers" },
  { basisState: "unknown basis", basis: null, gain: null, percent: null,
    displayedGain: /Gain\/loss unavailable/i, displayedPercent: "Unavailable", moversMessage: "Returns unavailable" },
  { basisState: "omitted basis with a server zero percentage", basis: undefined, gain: "25.00", percent: 0,
    displayedGain: /Gain\/loss unavailable/i, displayedPercent: "Unavailable", moversMessage: "Returns unavailable" },
])("shows the appropriate gain and percentage for $basisState", async ({
  basis, gain, percent, displayedGain, displayedPercent, moversMessage,
}) => {
  const position: Position = { symbol: "BASIS", type: "stock", native: "ZMW", price: "1.2500", quantity: "100.00000000",
    storedBasis: basis ?? null };
  const valuation = { value: "125.00", basis, gain, percent };
  setup({ ZMW: { holdings: [holding("ZMW", position, valuation)],
    summary: summary("ZMW", 1, valuation, { stock: "125.00" }) } });

  expect(await within(header()).findByText("K125,00", { exact: true })).toBeVisible();
  expect(header()).toHaveTextContent(displayedGain);
  await waitFor(() => expect(row(/\bBASIS\b/).getByRole("cell", { name: "K125,00" })).toBeVisible());
  if (displayedPercent) expect(row(/\bBASIS\b/).getByRole("cell", { name: displayedPercent })).toBeVisible();
  else expect(row(/\bBASIS\b/).queryByText(/%/)).not.toBeInTheDocument();
  if (displayedPercent === "0.0%") expect(header()).toHaveTextContent(/\b0\.0%/);
  else expect(header()).not.toHaveTextContent("%");

  const movers = within(screen.getByRole("heading", { name: "Top Movers" }).parentElement!);
  expect(movers.getByText(moversMessage, { exact: true })).toBeVisible();
  if (moversMessage === "Returns unavailable") expect(movers.queryByText("No significant movers")).not.toBeInTheDocument();
});
