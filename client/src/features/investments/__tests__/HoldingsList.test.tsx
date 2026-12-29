import { render, screen, fireEvent, within } from "@testing-library/react";
import { HoldingsList } from "../components/HoldingsList";
import { formatCurrency } from "@/lib/format";
import { TestWrapper } from "@/test/test-utils";
import type { Holding } from "@/hooks/useInvestments";

// Mock child modal
vi.mock("../components/RecordInvestmentTransactionModal", () => ({
  RecordInvestmentTransactionModal: ({ children }: any) => <>{children}</>,
}));

describe("HoldingsList", () => {
  const money = (amount: string) => ({ amount, currency: "ZMW" });
  const mockFormatCurrency = (val: number | `${number}`, curr: string) => {
    const text = String(val);
    const amount = text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
    return `${curr} ${amount}`;
  };
  const datedHolding: Holding = {
    id: "price-holding",
    householdId: "household",
    accountId: "account",
    securityId: "security",
    quantity: "100",
    costBasis: "100.00",
    costBasisZmw: "100.00",
    acquiredDate: null,
    acquisitionFxRate: null,
    createdAt: "2000-01-01T00:00:00Z",
    updatedAt: "2000-01-01T00:00:00Z",
    currentValue: { amount: "314.15", currency: "ZMW" },
    security: {
      id: "security",
      symbol: "LOCAL",
      name: "Household-priced security",
      type: "stock",
      currency: "ZMW",
      exchange: null,
      isOffshore: false,
      sector: null,
      cusipIsin: null,
      currentPrice: "3.1415",
      lastPriceUpdate: "2000-01-01T00:00:00Z",
      withholdingTaxRate: "0.00",
      createdAt: "2000-01-01T00:00:00Z",
      updatedAt: "2000-01-01T00:00:00Z",
    },
  };
  const mockHoldings: Holding[] = [
    {
      ...datedHolding,
      id: "1",
      quantity: "100",
      costBasis: "909.09",
      costBasisZmw: "909.09",
      currentValue: money("1000.00"),
      costBasisBase: money("909.09"),
      gainLoss: money("90.91"),
      gainLossPercent: 10,
      security: {
        ...datedHolding.security!,
        symbol: "AAPL",
        name: "Apple Inc",
        type: "stock",
        currentPrice: "150",
      },
    },
    {
      ...datedHolding,
      id: "2",
      quantity: "50",
      costBasis: "1904.76",
      costBasisZmw: "1904.76",
      currentValue: money("2000.00"),
      costBasisBase: money("1904.76"),
      gainLoss: money("95.24"),
      gainLossPercent: 5,
      security: {
        ...datedHolding.security!,
        symbol: "GOOGL",
        name: "Alphabet Inc",
        type: "stock",
        currentPrice: "2800",
      },
    },
  ];

  it("renders holdings correctly", () => {
    render(
      <TestWrapper>
        <HoldingsList
          holdings={mockHoldings}
          displayCurrency="ZMW"
          formatCurrency={mockFormatCurrency}
        />
      </TestWrapper>
    );

    expect(screen.getByText("AAPL")).toBeInTheDocument();
    expect(screen.getByText("GOOGL")).toBeInTheDocument();
    expect(screen.getByText("ZMW 1000")).toBeInTheDocument();
    expect(screen.getByText("ZMW 2000")).toBeInTheDocument();
  });

  it("shows the selected household validity instead of a stale global price warning", () => {
    const holding: Holding = {
      ...datedHolding,
      security: {
        ...datedHolding.security!,
        valuationPrice: {
          source: "manual",
          effectiveDate: "2026-01-01",
          validThrough: "2099-12-31",
          recordedAt: "2026-01-01T00:00:00Z",
        },
      },
    };
    render(
      <TestWrapper>
        <HoldingsList holdings={[holding]} displayCurrency="ZMW" formatCurrency={mockFormatCurrency} />
      </TestWrapper>,
    );
    expect(screen.getByText("Household price, valid through 2099-12-31")).toBeInTheDocument();
    expect(screen.queryByTitle(/^Price stale/)).not.toBeInTheDocument();
  });

  it("retains the stale warning for an old selected reference price", () => {
    render(
      <TestWrapper>
        <HoldingsList holdings={[datedHolding]} displayCurrency="ZMW" formatCurrency={mockFormatCurrency} />
      </TestWrapper>,
    );
    expect(screen.getByTitle(/^Price stale/)).toBeInTheDocument();
    expect(screen.queryByText(/Household price, valid through/)).not.toBeInTheDocument();
  });

  it("shows a price finer than a cent and a small share count in full", () => {
    const small: Holding = { ...datedHolding, quantity: "0.00041250",
      security: { ...datedHolding.security!, currentPrice: "0.0450" } };
    render(
      <TestWrapper>
        <HoldingsList holdings={[small]} displayCurrency="ZMW" formatCurrency={(amount, currency, digits) =>
          formatCurrency(amount, currency, "US", digits)} />
      </TestWrapper>,
    );
    expect(screen.getByText("K0.045")).toBeInTheDocument();
    expect(screen.getByText("0.0004125")).toBeInTheDocument();
  });

  it("shows and sorts share counts that differ only in the eighth decimal place", () => {
    const row = (id: string, symbol: string, quantity: string): Holding =>
      ({ ...datedHolding, id, quantity, security: { ...datedHolding.security!, symbol } });
    render(
      <TestWrapper>
        <HoldingsList holdings={[row("less", "LESS", "123456789.12345677"), row("more", "MORE", "123456789.12345678")]}
          displayCurrency="ZMW" formatCurrency={mockFormatCurrency} />
      </TestWrapper>,
    );
    fireEvent.click(screen.getByText("Quantity"));

    const rows = screen.getAllByRole("row");
    expect(rows[1]).toHaveTextContent("MORE");
    expect(rows[1]).toHaveTextContent("123,456,789.12345678");
    expect(rows[2]).toHaveTextContent("123,456,789.12345677");
  });

  it("says a holding has no price instead of showing zero, and sorts it after priced ones", () => {
    const row = (id: string, symbol: string, currentPrice: string | null): Holding =>
      ({ ...datedHolding, id, security: { ...datedHolding.security!, symbol, currentPrice } });
    const emptied: Holding = { ...row("none", "NONE", null), quantity: "0", currentValue: { amount: "0.00", currency: "ZMW" } };
    render(
      <TestWrapper>
        <HoldingsList holdings={[emptied, row("free", "FREE", "0.0000"), row("top", "TOP", "99999999999.9999")]} displayCurrency="ZMW"
          formatCurrency={(amount, currency, digits) => formatCurrency(amount, currency, "US", digits)} />
      </TestWrapper>,
    );
    for (const symbols of [["TOP", "FREE", "NONE"], ["FREE", "TOP", "NONE"]]) {
      fireEvent.click(screen.getByText("Price"));
      expect(screen.getAllByRole("row").slice(1).map((line) => symbols.find((symbol) => line.textContent?.includes(symbol)))).toEqual(symbols);
    }
    expect(screen.getAllByText("No price")).toHaveLength(1);
    expect(screen.getByText("K99,999,999,999.9999")).toBeInTheDocument();
  });

  it("sorts by value by default (descending)", () => {
    render(
      <TestWrapper>
        <HoldingsList
          holdings={mockHoldings}
          displayCurrency="ZMW"
          formatCurrency={mockFormatCurrency}
        />
      </TestWrapper>
    );

    const rows = screen.getAllByRole("row");
    // Row 0 is header. Row 1 should be GOOGL (2000), Row 2 AAPL (1000)
    expect(rows[1]).toHaveTextContent("GOOGL");
    expect(rows[2]).toHaveTextContent("AAPL");
  });

  it("ranks confirmed returns before zero or unknown cost basis in both directions", () => {
    const valuations = [
      { symbol: "ZERO-COST", value: "155.00", basis: "0.00", gain: "155.00", percent: 0 },
      { symbol: "LOSS", value: "75.00", basis: "100.00", gain: "-25.00", percent: -25 },
      { symbol: "UNKNOWN-COST", value: "145.00", basis: null, gain: null, percent: null },
      { symbol: "FLAT", value: "120.00", basis: "120.00", gain: "0.00", percent: 0 },
      { symbol: "PROFIT", value: "150.00", basis: "100.00", gain: "50.00", percent: 50 },
    ];
    const holdings: Holding[] = valuations.map(({ symbol, value, basis, gain, percent }) => ({
      ...datedHolding,
      id: symbol,
      currentValue: money(value),
      costBasis: basis,
      costBasisZmw: basis,
      costBasisBase: basis === null ? null : money(basis),
      gainLoss: gain === null ? null : money(gain),
      gainLossPercent: percent,
      security: { ...datedHolding.security!, symbol },
    }));
    render(<TestWrapper>
      <HoldingsList holdings={holdings} displayCurrency="ZMW"
        formatCurrency={(amount, currency, digits) => formatCurrency(amount, currency, "US", digits)} />
    </TestWrapper>);

    const sortGainLoss = screen.getByRole("button", { name: "Gain/Loss" });
    const gainColumn = screen.getAllByRole("columnheader").findIndex(header => header.contains(sortGainLoss));
    const row = (symbol: string) => screen.getByRole("row", { name: new RegExp(`\\b${symbol}\\b`) });
    const gainCell = (symbol: string) => within(within(row(symbol)).getAllByRole("cell")[gainColumn]);

    for (const expected of [["PROFIT", "FLAT", "LOSS"], ["LOSS", "FLAT", "PROFIT"]]) {
      fireEvent.click(sortGainLoss);
      const rows = screen.getAllByRole("row").slice(1);
      expect(rows).toHaveLength(5);
      expect(rows.slice(0, 3)).toEqual(expected.map(row));
      expect(rows.slice(3)).toEqual(expect.arrayContaining([row("ZERO-COST"), row("UNKNOWN-COST")]));
      expect(gainCell("FLAT").getByText("0.0%", { exact: true })).toBeVisible();
      for (const symbol of ["ZERO-COST", "UNKNOWN-COST"]) {
        expect(gainCell(symbol).getByText("Unavailable", { exact: true })).toBeVisible();
        expect(gainCell(symbol).queryByText(/%$/)).not.toBeInTheDocument();
      }
    }
  });

  it("sorts by name when header clicked", () => {
    render(
      <TestWrapper>
        <HoldingsList
          holdings={mockHoldings}
          displayCurrency="ZMW"
          formatCurrency={mockFormatCurrency}
        />
      </TestWrapper>
    );

    const nameHeader = screen.getByText("Name");
    fireEvent.click(nameHeader); // Sorts DESC first by default logic or ASC?
    // Implementation says: if new field, set to DESC.
    // So 'Name' clicked -> Name DESC (GOOGL first)
    // Wait, let's check implementation behavior:
    // "setSortField(field); setSortDirection('desc');"
    // So Name DESC -> GOOGL first.

    let rows = screen.getAllByRole("row");
    expect(rows[1]).toHaveTextContent("GOOGL");
    expect(rows[2]).toHaveTextContent("AAPL");

    // Click again -> Name ASC (AAPL first)
    fireEvent.click(nameHeader);
    rows = screen.getAllByRole("row");
    expect(rows[1]).toHaveTextContent("AAPL");
    expect(rows[2]).toHaveTextContent("GOOGL");
  });
});
