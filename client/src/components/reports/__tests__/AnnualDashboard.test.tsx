import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { AnnualDashboard } from "../AnnualDashboard";
import * as hooks from "@/hooks/use-report-widget-preferences";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReportWidgetPreferences, ReportsNetWorthResponse } from "@shared/reports";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { setCalendarTimeZone } from "@/lib/calendarZone";

vi.mock("@/hooks/use-settings", async importOriginal => ({
  ...(await importOriginal<typeof import("@/hooks/use-settings")>()),
  useDisplaySettings: () => ({
    data: { currency: "USD", numberFormat: "US", timezone: "Africa/Lusaka", theme: "light" },
    isLoading: false,
  }),
}));

const netWorth: ReportsNetWorthResponse = {
  range: { from: "2026-01-01", to: "2026-12-31", interval: "month", baseCurrency: "ZMW" },
  historyCoverage: "current_only",
  latest: {
    date: "2026-06-30",
    assets: { amount: "120.25", currency: "ZMW" },
    liabilities: { amount: "20.00", currency: "ZMW" },
    netWorth: { amount: "100.25", currency: "ZMW" },
  },
  series: [{ id: "Net Worth", data: [{ x: "2026-06-30", y: { amount: "100.25", currency: "ZMW" } }] }],
};

// Mock the hooks
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useReportWidgetPreferences: vi.fn(),
  useWidgetToggle: vi.fn(() => ({ toggleWidget: vi.fn() })),
  useWidgetOnboarding: vi.fn(() => ({ resetOnboarding: vi.fn() })),
  useResetReportWidgetPreferences: vi.fn(() => ({ mutateAsync: vi.fn() })),
  useCustomCharts: vi.fn(() => ({
    customCharts: [],
    addCustomChart: vi.fn(),
    updateCustomChart: vi.fn(),
    deleteCustomChart: vi.fn(),
  })),
  useUpdateReportWidgetPreferences: vi.fn(() => ({ mutate: vi.fn() })),
}));

vi.mock("@/hooks/use-reports", () => ({
  useReportsAnnual: vi.fn(() => ({ data: null, isLoading: false })),
  useCurrentYearRange: vi.fn(() => ({
    from: "2026-01-01",
    to: "2026-12-31",
    year: 2026,
  })),
  useReportsDebt: vi.fn(() => ({ data: null, isLoading: false })),
  useReportsNetWorthChanges: vi.fn(() => ({ data: null, isLoading: false })),
  useReportsNetWorth: vi.fn(() => ({ data: netWorth, isLoading: false })),
  useReportsFinancialRatios: vi.fn(() => ({ data: null, isLoading: false })),
}));

vi.mock("@/hooks/use-drilldown", () => ({
  useDrillDown: vi.fn(() => ({ drillDown: vi.fn() })),
}));

// Mock the widgets to avoid complex rendering
vi.mock("../AnnualSummaryWidget", () => ({
  default: () => <div data-testid="summary-widget">Summary</div>,
}));
vi.mock("../GoalsProgressWidget", () => ({
  GoalsProgressWidget: () => <div data-testid="goals-widget">Goals</div>,
}));
vi.mock("../ExpenseClassificationWidget", () => ({
  ExpenseClassificationWidget: () => (
    <div data-testid="expense-widget">Expenses</div>
  ),
}));
vi.mock("../TrendingWidget", () => ({
  TrendingWidget: () => <div data-testid="trending-widget">Trending</div>,
}));
vi.mock("../ComparisonWidget", () => ({
  ComparisonWidget: () => <div data-testid="comparison-widget">Comparison</div>,
}));
vi.mock("../FinancialRatiosWidget", () => ({
  FinancialRatiosWidget: () => <div>Financial Ratios</div>,
}));
vi.mock("../ForecastWidget", () => ({
  ForecastWidget: () => <div>Forecast</div>,
}));
vi.mock("../NetWorthChangesWidget", () => ({
  NetWorthChangesWidget: () => <div>Net Worth Changes</div>,
}));
vi.mock("../DebtAnalysisWidget", () => ({
  DebtAnalysisWidget: () => <div>Debt Analysis</div>,
}));
vi.mock("../SubcategoryBreakdownWidget", () => ({
  SubcategoryBreakdownWidget: () => <div>Subcategory Breakdown</div>,
}));
vi.mock("../MonthlyTrendsWidget", () => ({
  default: () => <div>Monthly Trends</div>,
}));
vi.mock("../CumulativeGrowthWidget", () => ({
  default: () => <div>Cumulative Growth</div>,
}));
vi.mock("../CategoryBreakdownWidget", () => ({
  default: () => <div>Category Breakdown</div>,
}));
vi.mock("../CustomChartWidget", () => ({
  default: () => <div>Custom Chart</div>,
}));
vi.mock("../CustomizeDashboardModal", () => ({
  CustomizeDashboardModal: () => <div>Customize Modal</div>,
}));
vi.mock("../CustomChartBuilderModal", () => ({
  CustomChartBuilderModal: () => <div>Chart Builder</div>,
}));

const createTestQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={createTestQueryClient()}>
    <SettingsProvider>{children}</SettingsProvider>
  </QueryClientProvider>
);

const originalTheme = document.documentElement.className;
afterEach(() => {
  setCalendarTimeZone(null);
  document.documentElement.className = originalTheme;
});

async function expectHealthyDefaultWidgets() {
  const netWorth = within(await screen.findByRole("region", { name: "Net Worth Trend" }));
  expect(await netWorth.findByText("K100.25")).toBeVisible();
  expect(screen.queryByText("Failed to load widget")).not.toBeInTheDocument();
}

describe("AnnualDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows an actionable preference read failure and disables customization until the retry succeeds", async () => {
    const refetch = vi.fn();
    vi.mocked(hooks.useReportWidgetPreferences).mockReturnValue({ data: undefined, isLoading: false, error: new Error("Preferences unavailable"), refetch } as unknown as ReturnType<typeof hooks.useReportWidgetPreferences>);
    const view = render(<TestWrapper><AnnualDashboard /></TestWrapper>);
    expect(screen.getByRole("alert")).toHaveTextContent("Try again in a moment.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Preferences unavailable");
    expect(screen.getByRole("button", { name: "Customize Layout" })).toBeDisabled();
    expect(screen.queryByTestId("summary-widget")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry Loading Preferences" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    vi.mocked(hooks.useReportWidgetPreferences).mockReturnValue({ data: { coreWidgets: {}, optionalWidgets: {}, customCharts: [] }, isLoading: false, error: null, refetch } as unknown as ReturnType<typeof hooks.useReportWidgetPreferences>);
    view.rerender(<TestWrapper><AnnualDashboard /></TestWrapper>);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Customize Layout" })).toBeEnabled();
    await expectHealthyDefaultWidgets();
  });

  it("should render loading skeleton when loading", () => {
    (hooks.useReportWidgetPreferences as any).mockReturnValue({
      data: null,
      isLoading: true,
    });

    const { container } = render(
      <TestWrapper>
        <AnnualDashboard />
      </TestWrapper>
    );
    expect(
      container.getElementsByClassName("animate-pulse").length
    ).toBeGreaterThan(0);
  });

  it("should render core widgets when enabled", async () => {
    (hooks.useReportWidgetPreferences as any).mockReturnValue({
      data: {
        coreWidgets: {
          summaryCards: { enabled: true, order: 0 },
          goalProgress: { enabled: true, order: 1 },
          fixedVariableExpenses: { enabled: true, order: 2 },
        },
        optionalWidgets: {},
      },
      isLoading: false,
    });

    render(
      <TestWrapper>
        <AnnualDashboard />
      </TestWrapper>
    );

    expect(screen.getByTestId("summary-widget")).toBeDefined();
    expect(screen.getByTestId("goals-widget")).toBeDefined();
    expect(screen.getByTestId("expense-widget")).toBeDefined();
    await expectHealthyDefaultWidgets();
  });

  it("renders tied optional widgets in metadata order regardless of saved key order", async () => {
    const preferences: ReportWidgetPreferences = {
      coreWidgets: {},
      optionalWidgets: {
        forecast: { enabled: true, order: 1, chartType: "area" },
        cumulativeGrowth: { enabled: true, order: 1, chartType: "default" },
      },
      customCharts: [],
      hasCompletedWidgetSetup: true,
    };
    vi.mocked(hooks.useReportWidgetPreferences, { partial: true }).mockReturnValue({
      data: preferences,
      isLoading: false,
    });

    render(<TestWrapper><AnnualDashboard /></TestWrapper>);

    const growth = await screen.findByText("Cumulative Growth", { exact: true });
    const forecast = await screen.findByText("Forecast", { exact: true });
    expect(growth.compareDocumentPosition(forecast) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("should not render hidden widgets", async () => {
    (hooks.useReportWidgetPreferences as any).mockReturnValue({
      data: {
        coreWidgets: {
          summaryCards: { enabled: true, order: 0 },
          goalProgress: { enabled: false, order: 1 }, // Disabled
          fixedVariableExpenses: { enabled: true, order: 2 },
        },
        optionalWidgets: {},
      },
      isLoading: false,
    });

    render(
      <TestWrapper>
        <AnnualDashboard />
      </TestWrapper>
    );

    expect(screen.getByTestId("summary-widget")).toBeDefined();
    expect(screen.queryByTestId("goals-widget")).toBeNull();
    expect(screen.getByTestId("expense-widget")).toBeDefined();
    await expectHealthyDefaultWidgets();
  });

  it("should render empty state when all widgets disabled", () => {
    (hooks.useReportWidgetPreferences as any).mockReturnValue({
      data: {
        coreWidgets: {
          summaryCards: { enabled: false },
          goalProgress: { enabled: false },
          fixedVariableExpenses: { enabled: false },
        },
        optionalWidgets: {
          monthlyTrends: { enabled: false, order: 0 },
        },
      },
      isLoading: false,
    });

    render(
      <TestWrapper>
        <AnnualDashboard />
      </TestWrapper>
    );

    expect(screen.getByText(/All widgets are currently hidden/i)).toBeDefined();
  });
});
