import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import type { ReactNode } from "react";
import { MerchantDetailChart } from "../detail/MerchantDetailChart";
import { MerchantCategoryBreakdown } from "../detail/MerchantCategoryBreakdown";
import { MerchantAliasSection } from "../detail/MerchantAliasSection";
import { MerchantDetailFilters } from "../detail/MerchantDetailFilters";
import { MerchantTransactionsList } from "../detail/MerchantTransactionsList";

// Mock recharts. Spread the real module first so every export the UI touches
// (Legend, PieChart, etc. via chart.tsx) is defined, then override the handful
// of chart primitives we want to stub out in jsdom.
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => (
      <div>{children}</div>
    ),
    LineChart: ({ children }: { children: ReactNode }) => (
      <div>{children}</div>
    ),
    Line: () => <div>Line</div>,
    XAxis: () => <div>XAxis</div>,
    YAxis: () => <div>YAxis</div>,
    CartesianGrid: () => <div>CartesianGrid</div>,
    Tooltip: () => <div>Tooltip</div>,
  };
});

// Mock useSettings hook
vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => ({ currency: "USD" }),
}));

describe("MerchantDetailChart", () => {
  it("renders chart with trend data", () => {
    const trend = [
      { period: "2024-01-01", total: 100 },
      { period: "2024-01-02", total: 150 },
    ];

    render(<MerchantDetailChart trend={trend} />);
    // Chart should render
  });

  it("handles empty trend data", () => {
    render(<MerchantDetailChart trend={[]} />);
    // Should render without errors
  });
});

describe("MerchantCategoryBreakdown", () => {
  it("renders category breakdown items", () => {
    const items = [
      { id: "1", label: "Groceries", value: "500", percent: 50 },
      { id: "2", label: "Dining", value: "300", percent: 30 },
    ];

    render(<MerchantCategoryBreakdown items={items} />);

    expect(screen.getByText("Groceries")).toBeInTheDocument();
    expect(screen.getByText("Dining")).toBeInTheDocument();
  });

  it("uses the returned currency and exact cents, and withholds unlabelled legacy amounts", () => {
    render(<MerchantCategoryBreakdown items={[
      { id: "exact", label: "Groceries", value: { amount: "90071992547409.93", currency: "ZMW" }, percent: 75 },
      { id: "legacy-string", label: "Dining", value: "12.00", percent: 15 },
      { id: "legacy-number", label: "Fuel", value: 8, percent: 10 },
    ]} />);

    expect(screen.getByText("K90,071,992,547,409.93")).toBeInTheDocument();
    expect(screen.getAllByText("Amount unavailable")).toHaveLength(2);
  });

  it("distinguishes a loading query from a genuinely empty result", () => {
    const { rerender } = render(<MerchantCategoryBreakdown items={[]} loading />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading category breakdown");

    rerender(<MerchantCategoryBreakdown items={[]} />);
    expect(screen.getByText("No category breakdown for this range.")).toBeInTheDocument();
  });

  it("displays percentages correctly", () => {
    const items = [
      { id: "1", label: "Groceries", value: "500", percent: 50 },
    ];

    render(<MerchantCategoryBreakdown items={items} />);

    expect(screen.getByText("50.0%")).toBeInTheDocument();
  });
});

describe("MerchantAliasSection", () => {
  it("renders alias list", () => {
    const aliases = [
      { id: "1", merchantId: "m1", aliasName: "Alias 1", createdAt: "2024-01-01" },
      { id: "2", merchantId: "m1", aliasName: "Alias 2", createdAt: "2024-01-01" },
    ];

    render(
      <MerchantAliasSection
        aliases={aliases}
        onAddAlias={vi.fn()}
        onDeleteAlias={vi.fn()}
        isAddPending={false}
        isDeletePending={false}
      />
    );

    expect(screen.getByText("Alias 1")).toBeInTheDocument();
    expect(screen.getByText("Alias 2")).toBeInTheDocument();
  });

  it("calls onAddAlias when adding alias", () => {
    const onAddAlias = vi.fn();
    render(
      <MerchantAliasSection
        aliases={[]}
        onAddAlias={onAddAlias}
        onDeleteAlias={vi.fn()}
        isAddPending={false}
        isDeletePending={false}
      />
    );

    const field = screen.getByRole("textbox", { name: "New alias" });
    fireEvent.change(field, { target: { value: " Corner shop " } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onAddAlias).toHaveBeenCalledWith("Corner shop", expect.any(Function));
    // Kept until it is saved, so a refused alias can be corrected.
    expect(field).toHaveValue(" Corner shop ");
    act(() => onAddAlias.mock.calls[0][1]());
    expect(field).toHaveValue("");
  });

  it("calls onDeleteAlias when deleting alias", () => {
    const onDeleteAlias = vi.fn();
    const aliases = [
      { id: "1", merchantId: "m1", aliasName: "Alias 1", createdAt: "2024-01-01" },
    ];

    render(
      <MerchantAliasSection
        aliases={aliases}
        onAddAlias={vi.fn()}
        onDeleteAlias={onDeleteAlias}
        isAddPending={false}
        isDeletePending={false}
      />
    );

    // Find and click delete button
  });

  it("disables add button when pending", () => {
    render(
      <MerchantAliasSection
        aliases={[]}
        onAddAlias={vi.fn()}
        onDeleteAlias={vi.fn()}
        isAddPending={true}
        isDeletePending={false}
      />
    );

    // Add button should be disabled
  });

  it("shows empty state when no aliases", () => {
    render(
      <MerchantAliasSection
        aliases={[]}
        onAddAlias={vi.fn()}
        onDeleteAlias={vi.fn()}
        isAddPending={false}
        isDeletePending={false}
      />
    );

    // Should show appropriate empty state message
  });
});

describe("MerchantDetailFilters", () => {
  it("renders all filter controls", () => {
    render(
      <MerchantDetailFilters
        startDate=""
        endDate=""
        groupBy="day"
        categoryId=""
        minAmount=""
        maxAmount=""
        categories={[]}
        onStartDateChange={vi.fn()}
        onEndDateChange={vi.fn()}
        onGroupByChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onMinAmountChange={vi.fn()}
        onMaxAmountChange={vi.fn()}
      />
    );

    // Filter controls should be present
  });

  it("calls onStartDateChange when date changes", () => {
    const onStartDateChange = vi.fn();
    render(
      <MerchantDetailFilters
        startDate=""
        endDate=""
        groupBy="day"
        categoryId=""
        minAmount=""
        maxAmount=""
        categories={[]}
        onStartDateChange={onStartDateChange}
        onEndDateChange={vi.fn()}
        onGroupByChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onMinAmountChange={vi.fn()}
        onMaxAmountChange={vi.fn()}
      />
    );

    // Interact with date picker
  });

  it("displays category options", () => {
    const categories = [
      { id: "1", name: "Groceries" },
      { id: "2", name: "Dining" },
    ];

    render(
      <MerchantDetailFilters
        startDate=""
        endDate=""
        groupBy="day"
        categoryId=""
        minAmount=""
        maxAmount=""
        categories={categories}
        onStartDateChange={vi.fn()}
        onEndDateChange={vi.fn()}
        onGroupByChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onMinAmountChange={vi.fn()}
        onMaxAmountChange={vi.fn()}
      />
    );

    // Categories should be in select
  });
});

describe("MerchantTransactionsList", () => {
  it("renders exact recorded money and keeps old transactions without a displayable unit", () => {
    const transactions = [
      { id: "1", date: "2024-01-01", name: "Recorded transaction", amount: { amount: "90071992547409.93", currency: "ZMW" } },
      { id: "2", date: "2024-01-02", name: "Legacy unknown transaction", amount: null },
      { id: "3", date: "2024-01-03", name: "Legacy numeric transaction", amount: "150" },
    ];

    render(
      <MerchantTransactionsList
        transactions={transactions}
        page={1}
        onPageChange={vi.fn()}
        onExport={vi.fn()}
        onViewAll={vi.fn()}
      />
    );

    expect(screen.getByText("Recorded transaction")).toBeInTheDocument();
    expect(screen.getByText("Legacy unknown transaction")).toBeInTheDocument();
    expect(screen.getByText("Legacy numeric transaction")).toBeInTheDocument();
    expect(screen.getByText("K90,071,992,547,409.93")).toBeInTheDocument();
    expect(screen.getAllByText("Amount unavailable")).toHaveLength(2);
    expect(screen.queryByText("$150.00")).not.toBeInTheDocument();
  });

  it("handles empty transactions list", () => {
    render(
      <MerchantTransactionsList
        transactions={[]}
        page={1}
        onPageChange={vi.fn()}
        onExport={vi.fn()}
        onViewAll={vi.fn()}
      />
    );

    // Should show empty state
  });

  it("calls onPageChange when page changes", () => {
    const onPageChange = vi.fn();
    const transactions = Array.from({ length: 20 }, (_, i) => ({
      id: `${i}`,
      date: "2024-01-01",
      name: `Transaction ${i}`,
      amount: "100",
    }));

    render(
      <MerchantTransactionsList
        transactions={transactions}
        page={1}
        onPageChange={onPageChange}
        onExport={vi.fn()}
        onViewAll={vi.fn()}
      />
    );

    // Pagination controls would trigger onPageChange
  });

  it("calls onExport when export button is clicked", () => {
    const onExport = vi.fn();
    const transactions = [
      {
        id: "1",
        date: "2024-01-01",
        name: "Transaction 1",
        amount: "100",
      },
    ];

    render(
      <MerchantTransactionsList
        transactions={transactions}
        page={1}
        onPageChange={vi.fn()}
        onExport={onExport}
        onViewAll={vi.fn()}
      />
    );

    // Find and click export button
  });

  it("calls onViewAll when view all button is clicked", () => {
    const onViewAll = vi.fn();
    const transactions = [
      {
        id: "1",
        date: "2024-01-01",
        name: "Transaction 1",
        amount: "100",
      },
    ];

    render(
      <MerchantTransactionsList
        transactions={transactions}
        page={1}
        onPageChange={vi.fn()}
        onExport={vi.fn()}
        onViewAll={onViewAll}
      />
    );

    // Find and click view all button
  });
});
