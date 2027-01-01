/** @vitest-environment jsdom */
import type { ReactElement, ReactNode } from "react";
import type { ReportWidgetPreferences, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { onlineManager, QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { reportKeys } from "@/hooks/use-reports";
import { formatCurrency } from "@/lib/money";
import { protectedFetch } from "@/lib/protected-fetch";
import { AnnualDashboard } from "../AnnualDashboard";
import CategoryBreakdownWidget from "../CategoryBreakdownWidget";
import { SubcategoryBreakdownWidget } from "../SubcategoryBreakdownWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
const demo = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/lib/mockReportsData", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  get USE_MOCK_DATA() { return demo.enabled; },
}));
vi.mock("wouter", async importOriginal => ({
  ...(await importOriginal<typeof import("wouter")>()),
  useSearch: () => "year=2026",
}));
vi.mock("@/hooks/use-settings", async importOriginal => ({
  ...(await importOriginal<typeof import("@/hooks/use-settings")>()),
  useCategories: () => ({ data: { groups: [{ id: "food", name: "Food", isArchived: false }] } }),
}));

type PieDatum = { id: string; value: number };
type TooltipStubProps = { content?: ReactElement; datum?: PieDatum };

// Simulate an active slice without SVG geometry. The widget's real tooltip
// content still resolves the label and invokes the supplied formatter.
vi.mock("recharts", async importOriginal => {
  const actual = await importOriginal<typeof import("recharts")>();
  const { Children, cloneElement, isValidElement } = await import("react");
  const Pie = (_props: { data: PieDatum[] }) => null;
  const Tooltip = ({ content, datum }: TooltipStubProps) => {
    if (!datum || !isValidElement<Record<string, unknown>>(content)) return null;
    return (
      <div data-testid="active-pie-tooltip">
        {cloneElement(content, {
          active: true,
          payload: [{ dataKey: "value", name: datum.id, value: datum.value, payload: datum }],
        })}
      </div>
    );
  };
  return {
    ...actual,
    Pie,
    Cell: () => null,
    Tooltip,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <>{children}</>,
    PieChart: ({ children }: { children: ReactNode }) => {
      const chartChildren = Children.toArray(children);
      const pie = chartChildren.find(child =>
        isValidElement<{ data: PieDatum[] }>(child) && child.type === Pie);
      const datum = isValidElement<{ data: PieDatum[] }>(pie) ? pie.props.data[0] : undefined;
      return (
        <div data-testid="report-pie">
          {chartChildren.map(child =>
            isValidElement<TooltipStubProps>(child) && child.type === Tooltip
              ? cloneElement(child, { datum })
              : child)}
        </div>
      );
    },
  };
});

const range = { from: "2026-01-01", to: "2026-12-31" };
const timezone = "Africa/Lusaka";
const sharedParams = { ...range, timezone };
const groupParams = { ...sharedParams, groupBy: "categoryGroup", limit: 8 } as const;
const subcategoryKey = reportKeys.subcategoryBreakdown({ ...sharedParams, type: "expense" });
const goalsQuery = { ...sharedParams, type: "savingsContributions" } as const;
const goalsKey = reportKeys.subcategoryBreakdown(goalsQuery);
const pieKeys = {
  expenses: reportKeys.spendingBreakdown(groupParams),
  income: reportKeys.spendingBreakdown({ ...groupParams, type: "income" }),
};
const money = (amount: string) => ({ amount, currency: "ZMW" });
const displayedAmount = (value: ReturnType<typeof money>) => formatCurrency(value).replace(/\s+/g, " ");
const success = (data: unknown) => Response.json({ success: true, data });
const rawErrorMessage = "Restricted report message sentinel";
const rawErrorDetail = "Restricted report detail sentinel";
const retryHints = {
  MISSING_FX_RATE: "An exchange rate this needs isn't available yet. If it converts into your household's currency, an owner or admin can add it in Settings, under Household.",
  FINANCIAL_DATA_UNAVAILABLE: "Some figures this needs can't be loaded right now. Try again later.",
};
const refused = (status: number, code: string) => Response.json({
  success: false,
  error: { code, message: rawErrorMessage, details: { source: rawErrorDetail } },
}, { status });
const fetchReport = vi.mocked(protectedFetch);
const clients: QueryClient[] = [];

function subcategory(id: string, label: string, amount: string, percent: number) {
  return {
    range: { ...range, currency: "ZMW" }, type: "expense", total: money("100.00"),
    items: [{ id, label, value: money(amount), percent, color: "#235", parentCategory: { id: "food", name: "Food" } }],
  };
}

function breakdown(id: string, label: string, percent: number) {
  return {
    range: { ...range, baseCurrency: "ZMW" }, groupBy: "categoryGroup", total: money("100.00"),
    items: [{ id, entityId: id, entityType: "categoryGroup", label, percent, value: money(percent.toFixed(2)), color: "#325" }],
  };
}

function savingsGoals(total: string, ...rows: Array<{ id: string; label: string; amount: string }>) {
  return {
    range: { ...range, currency: "ZMW" }, type: "savingsContributions", groupedBy: "goal", total: money(total),
    items: rows.map(({ id, label, amount }) => ({ id, label, value: money(amount) })),
  };
}

const healthyGoals = savingsGoals("90.00", { id: "emergency", label: "Emergency goal", amount: "90.00" });
const signedGoals = savingsGoals("35.50",
  { id: "emergency", label: "Emergency goal", amount: "125.75" },
  { id: "travel", label: "Travel goal correction", amount: "-90.25" },
);

function isGoalsRead(url: URL) {
  return url.pathname === "/api/reports/spending/subcategory" && url.searchParams.get("type") === "savingsContributions";
}

function expectGoalsReads(count: number) {
  const urls = fetchReport.mock.calls.map(([input]) => new URL(String(input), "https://example.test"));
  const target = urls.filter(isGoalsRead);
  expect(target).toHaveLength(count);
  for (const url of target) expect(Object.fromEntries(url.searchParams)).toEqual(goalsQuery);
  expect(urls.some(url => url.pathname === "/api/reports/annual")).toBe(false);
}

function mount(widget: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(<QueryClientProvider client={client}>{widget}</QueryClientProvider>);
  return client;
}

function refetch(client: QueryClient, queryKey: QueryKey) {
  act(() => { void client.refetchQueries({ queryKey, exact: true }); });
}

async function exerciseRefusedRefresh(
  client: QueryClient,
  queryKey: QueryKey,
  region: HTMLElement,
  supplyResponse: (reply: Promise<Response>) => void,
  expectWithheld: () => void,
  freshData: unknown,
  retryCode: keyof typeof retryHints = "MISSING_FX_RATE",
) {
  const user = userEvent.setup();
  const view = within(region);
  const prior = client.getQueryData(queryKey);
  expect(prior).toBeDefined();
  const denied = Promise.withResolvers<Response>();
  supplyResponse(denied.promise);

  act(() => onlineManager.setOnline(false));
  refetch(client, queryKey);
  await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused"));
  expect(await view.findByRole("status")).toHaveTextContent("Waiting for a connection to load this report.");
  await waitFor(expectWithheld);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching"));
  await waitFor(() => expect(view.queryByText("Waiting for a connection to load this report.")).not.toBeInTheDocument());
  expectWithheld();
  await act(async () => denied.resolve(refused(403, "FORBIDDEN")));
  const deniedAlert = within(await view.findByRole("alert"));
  expect(deniedAlert.getByRole("heading", { name: "Unable to load breakdown" })).toBeVisible();
  expect(deniedAlert.getByText("You don't have permission to do this in this household.")).toBeVisible();
  expect(region).not.toHaveTextContent(rawErrorMessage);
  expect(region).not.toHaveTextContent(rawErrorDetail);
  expect(client.getQueryData(queryKey)).toEqual(prior);
  expectWithheld();

  const failedRetry = Promise.withResolvers<Response>();
  supplyResponse(failedRetry.promise);
  await user.click(view.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching"));
  expectWithheld();
  await act(async () => failedRetry.resolve(refused(422, retryCode)));
  expect(await view.findByText(retryHints[retryCode])).toBeInTheDocument();
  expect(view.getByRole("alert")).toHaveTextContent(retryHints[retryCode]);
  expect(region).not.toHaveTextContent(rawErrorMessage);
  expect(region).not.toHaveTextContent(rawErrorDetail);
  expect(client.getQueryData(queryKey)).toEqual(prior);
  expectWithheld();

  const recovered = Promise.withResolvers<Response>();
  supplyResponse(recovered.promise);
  await user.click(view.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching"));
  expectWithheld();
  await act(async () => recovered.resolve(success(freshData)));
  await waitFor(() => expect(client.getQueryData(queryKey)).toEqual(freshData));
  await waitFor(() => expect(view.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument());
}

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  onlineManager.setOnline(true);
  fetchReport.mockReset();
  demo.enabled = false;
});

it("keeps the first Expense Details read waiting when offline", async () => {
  const next = subcategory("current", "Current expense", "19.25", 19.25);
  fetchReport.mockResolvedValueOnce(success(next));
  act(() => onlineManager.setOnline(false));
  const client = mount(<SubcategoryBreakdownWidget metric="expense" title="Expense Details" />);
  const view = within(screen.getByRole("region", { name: "Expense Details" }));

  await waitFor(() => expect(client.getQueryState(subcategoryKey)?.fetchStatus).toBe("paused"));
  expect(await view.findByRole("status")).toHaveTextContent("Waiting for a connection to load this report.");
  expect(fetchReport).not.toHaveBeenCalled();
  expect(view.getByRole("combobox", { name: "Category group" })).toBeEnabled();
  expect(view.queryByText(/No data for this period/)).not.toBeInTheDocument();
  expect(view.queryByRole("alert")).not.toBeInTheDocument();

  act(() => onlineManager.setOnline(true));
  expect(await view.findByText("Current expense")).toBeVisible();
  expect(view.getByText(displayedAmount(next.items[0].value))).toBeVisible();
  expect(fetchReport).toHaveBeenCalledTimes(1);
});

it.each(["progressBars", "donut"] as const)("displays exact Expense Details money in %s mode", async chartType => {
  const largeAmount = "9007199254740993.27";
  const exactAmount = /^€\s?9,007,199,254,740,993\.27$/;
  const initial = subcategory("large", "Large expense", largeAmount, 100);
  const money = { amount: largeAmount, currency: "EUR" };
  fetchReport.mockResolvedValueOnce(success({
    ...initial,
    range: { ...range, currency: money.currency },
    total: money,
    items: [{ ...initial.items[0], value: money }],
  }));
  mount(<SubcategoryBreakdownWidget metric="expense" title="Expense Details" defaultChartType={chartType} />);
  const view = within(screen.getByRole("region", { name: "Expense Details" }));
  const amount = await view.findByText(exactAmount);
  expect(amount).toBeVisible();
  if (chartType === "donut") {
    const tooltip = view.getByTestId("active-pie-tooltip");
    expect(tooltip).toContainElement(amount);
    expect(tooltip).toHaveTextContent("Large expense");
  } else {
    expect(view.getByRole("progressbar")).toBeInTheDocument();
    expect(view.getByText("Large expense")).toBeVisible();
  }
});

it.each(["progressBars", "donut"] as const)(
  "withholds prior Expense Details through a paused read and refused retry in %s mode",
  async chartType => {
    const prior = subcategory("private", "Earlier expense", "42.50", 42.5);
    const next = subcategory("current", "Current expense", "19.25", 19.25);
    const priorAmount = displayedAmount(prior.items[0].value);
    const supplyResponse = (reply: Promise<Response>) => { fetchReport.mockReturnValueOnce(reply); };
    supplyResponse(Promise.resolve(success(prior)));
    const client = mount(<SubcategoryBreakdownWidget metric="expense" defaultChartType={chartType} />);
    const region = screen.getByRole("region", { name: "Expense Subcategories" });
    const view = within(region);
    expect(await view.findByText(priorAmount)).toBeInTheDocument();
    expect(view.getByText("Earlier expense")).toBeInTheDocument();
    if (chartType === "progressBars") expect(view.getByText("(42.5%)")).toBeInTheDocument();
    else expect(view.getByTestId("active-pie-tooltip")).toHaveTextContent(priorAmount);

    await exerciseRefusedRefresh(client, subcategoryKey, region, supplyResponse, () => {
      expect(view.queryByText("Earlier expense")).not.toBeInTheDocument();
      expect(view.queryByText(priorAmount)).not.toBeInTheDocument();
      expect(view.queryByText("(42.5%)")).not.toBeInTheDocument();
      expect(view.queryByTestId("report-pie")).not.toBeInTheDocument();
      expect(view.queryByRole("progressbar")).not.toBeInTheDocument();
      expect(view.getByRole("combobox", { name: "Category group" })).toHaveTextContent("All Groups");
      expect(view.getByRole("combobox", { name: "Category group" })).toBeEnabled();
      expect(view.getByRole("button", { name: "Widget options" })).toBeEnabled();
    }, next);

    expect(await view.findByText(displayedAmount(next.items[0].value))).toBeInTheDocument();
    expect(view.getByText("Current expense")).toBeInTheDocument();
    expect(view.queryByText(priorAmount)).not.toBeInTheDocument();
    const urls = fetchReport.mock.calls.map(([input]) => String(input));
    expect(urls).toHaveLength(4);
    expect(new Set(urls).size).toBe(1);
    expect(urls[0]).toContain("/api/reports/spending/subcategory");
  },
);

it.each([
  { target: "expenses", title: "Expenses Breakdown", siblingTitle: "Income Breakdown", table: false },
  { target: "income", title: "Income Breakdown", siblingTitle: "Expenses Breakdown", table: true },
] as const)("withholds the $target pie independently through a refused retry", async ({ target, title, siblingTitle, table }) => {
  const prior = breakdown("restricted", "Earlier category", 62.5);
  const healthy = breakdown("healthy", "Healthy category", 23);
  const next = breakdown("updated", "Current category", 31.25);
  let reply = Promise.resolve(success(prior));
  const supplyResponse = (response: Promise<Response>) => { reply = response; };
  fetchReport.mockImplementation(async input => {
    const url = new URL(String(input), "https://example.test");
    if (isGoalsRead(url)) return success(healthyGoals);
    if (url.pathname !== "/api/reports/spending/breakdown" || url.searchParams.get("groupBy") !== "categoryGroup") {
      throw new Error("Unexpected report URL");
    }
    const request = url.searchParams.get("type") === "income" ? "income" : "expenses";
    return request === target ? (await reply).clone() : success(healthy);
  });
  const user = userEvent.setup();
  const client = mount(<CategoryBreakdownWidget />);
  const region = screen.getByRole("region", { name: title });
  const view = within(region);
  const sibling = within(screen.getByRole("region", { name: siblingTitle }));
  const savings = within(screen.getByRole("region", { name: "Savings Breakdown" }));
  expect(await view.findByText("62.5%")).toBeInTheDocument();
  expect(view.getAllByText("Earlier category")).toHaveLength(2);
  expect(view.getByTestId("active-pie-tooltip")).toHaveTextContent("62.5%");
  expect(view.getByTestId("active-pie-tooltip")).toHaveTextContent("Earlier category");
  expect(await sibling.findByText("23.0%")).toBeInTheDocument();
  expect(await savings.findByText("Emergency goal")).toBeInTheDocument();
  if (table) {
    await user.click(view.getByRole("button", { name: "View as table" }));
    expect(view.getByRole("table", { name: title })).toHaveTextContent("Earlier category");
    expect(view.getByRole("cell", { name: "62.5%" })).toBeInTheDocument();
  }

  await exerciseRefusedRefresh(client, pieKeys[target], region, supplyResponse, () => {
    expect(view.queryByText("Earlier category")).not.toBeInTheDocument();
    expect(view.queryByText("62.5%")).not.toBeInTheDocument();
    expect(view.queryByTestId("report-pie")).not.toBeInTheDocument();
    expect(view.queryByTestId("active-pie-tooltip")).not.toBeInTheDocument();
    expect(view.queryByRole("table")).not.toBeInTheDocument();
    expect(sibling.getByTestId("active-pie-tooltip")).toHaveTextContent("23.0%");
    expect(savings.getByText("Emergency goal")).toBeInTheDocument();
  }, next);

  expect(await view.findByText("31.3%")).toBeInTheDocument();
  expect(view.queryByText("Earlier category")).not.toBeInTheDocument();
  if (table) expect(view.getByRole("table", { name: title })).toHaveTextContent("Current category");
  else expect(view.getByTestId("active-pie-tooltip")).toHaveTextContent("Current category");
  const urls = fetchReport.mock.calls.map(([input]) => String(input));
  const breakdownUrls = urls.filter(url => url.startsWith("/api/reports/spending/breakdown?"));
  const targetUrls = breakdownUrls.filter(href =>
    (new URL(href, "https://example.test").searchParams.get("type") === "income") === (target === "income"));
  expect(targetUrls).toHaveLength(4);
  expect(new Set(targetUrls).size).toBe(1);
  // Savings figures are never treated as fresh, so coming back online reads them once more.
  expectGoalsReads(2);
  expect(urls).toHaveLength(7);
});

it("withholds signed Savings Breakdown contributions through refusal and retry without hiding either category pie", async () => {
  const prior = signedGoals;
  const next = savingsGoals("42.50",
    { id: "emergency", label: "Updated emergency goal", amount: "50.00" },
    { id: "home", label: "Home goal correction", amount: "-7.50" },
  );
  const priorCorrection = displayedAmount(prior.items[1].value);
  let goalsReply = Promise.resolve(success(prior));
  const supplyResponse = (response: Promise<Response>) => { goalsReply = response; };
  fetchReport.mockImplementation(async input => {
    const url = new URL(String(input), "https://example.test");
    if (isGoalsRead(url)) return (await goalsReply).clone();
    if (url.pathname !== "/api/reports/spending/breakdown" || url.searchParams.get("groupBy") !== "categoryGroup") {
      throw new Error("Unexpected report URL");
    }
    return success(url.searchParams.get("type") === "income"
      ? breakdown("income", "Healthy income", 23)
      : breakdown("expense", "Ordinary groceries", 47));
  });

  const client = mount(<CategoryBreakdownWidget />);
  const region = screen.getByRole("region", { name: "Savings Breakdown" });
  const view = within(region);
  const income = within(screen.getByRole("region", { name: "Income Breakdown" }));
  const expenses = within(screen.getByRole("region", { name: "Expenses Breakdown" }));
  const priorList = within(await view.findByRole("list", { name: "Savings goals" }));
  expect(priorList.getByText("Emergency goal")).toBeVisible();
  expect(priorList.getByText("Travel goal correction")).toBeVisible();
  expect(priorList.getByText(priorCorrection)).toBeVisible();
  expect(view.getByText("Total contributions").nextElementSibling).toHaveTextContent(displayedAmount(prior.total));
  expect(await income.findByText("23.0%")).toBeInTheDocument();
  expect(await expenses.findByText("47.0%")).toBeInTheDocument();
  expect(expenses.getByTestId("active-pie-tooltip")).toHaveTextContent("Ordinary groceries");
  expect(view.queryByText("Ordinary groceries")).not.toBeInTheDocument();
  expect(view.queryByText("Shortfall")).not.toBeInTheDocument();
  expect(view.queryByTestId("report-pie")).not.toBeInTheDocument();

  await exerciseRefusedRefresh(client, goalsKey, region, supplyResponse, () => {
    expect(view.queryByText("Emergency goal")).not.toBeInTheDocument();
    expect(view.queryByText("Travel goal correction")).not.toBeInTheDocument();
    expect(view.queryByText(priorCorrection)).not.toBeInTheDocument();
    expect(view.queryByText("Total contributions")).not.toBeInTheDocument();
    expect(view.queryByRole("list", { name: "Savings goals" })).not.toBeInTheDocument();
    expect(view.queryByTestId("report-pie")).not.toBeInTheDocument();
    expect(view.queryByTestId("active-pie-tooltip")).not.toBeInTheDocument();
    expect(expenses.getByTestId("active-pie-tooltip")).toHaveTextContent("47.0%");
    expect(income.getByTestId("active-pie-tooltip")).toHaveTextContent("23.0%");
  }, next, "FINANCIAL_DATA_UNAVAILABLE");

  const currentList = within(await view.findByRole("list", { name: "Savings goals" }));
  expect(currentList.getByText("Updated emergency goal")).toBeVisible();
  expect(currentList.getByText(displayedAmount(next.items[0].value))).toBeVisible();
  expect(currentList.getByText("Home goal correction")).toBeVisible();
  expect(currentList.getByText(displayedAmount(next.items[1].value))).toBeVisible();
  expect(view.getByText("Total contributions").nextElementSibling).toHaveTextContent(displayedAmount(next.total));
  expect(view.queryByText(priorCorrection)).not.toBeInTheDocument();
  expectGoalsReads(4);
  expect(fetchReport).toHaveBeenCalledTimes(6);
});

it.each([
  { savingsEnabled: false, visibleTitle: "Savings Breakdown", duplicateTitle: "Savings Contributions" },
  { savingsEnabled: true, visibleTitle: "Savings Contributions", duplicateTitle: "Savings Breakdown" },
])("shows one signed savings list in the dashboard with standalone enabled=$savingsEnabled", async ({
  savingsEnabled, visibleTitle, duplicateTitle,
}) => {
  const preferences: ReportWidgetPreferences = {
    coreWidgets: {},
    optionalWidgets: { categoryBreakdown: { enabled: true, order: 0, chartType: "default" } },
    customCharts: [],
    hasCompletedWidgetSetup: true,
  };
  if (savingsEnabled) preferences.optionalWidgets.savingsSubcategory = { enabled: true, order: 1, chartType: "default" };
  fetchReport.mockImplementation(async input => {
    const url = new URL(String(input), "https://example.test");
    if (url.pathname === "/api/settings/report-widgets") return success({ preferences });
    if (isGoalsRead(url)) return success(signedGoals);
    if (url.pathname !== "/api/reports/spending/breakdown") throw new Error("Unexpected dashboard report URL");
    return success(url.searchParams.get("type") === "income"
      ? breakdown("income", "Ordinary income", 23)
      : breakdown("expense", "Ordinary groceries", 47));
  });

  mount(<AnnualDashboard />);
  const savings = within(await screen.findByRole("region", { name: visibleTitle }));
  const goals = within(await savings.findByRole("list", { name: "Savings goals" }));
  expect(goals.getAllByRole("listitem")).toHaveLength(2);
  expect(goals.getByText("Emergency goal")).toBeVisible();
  expect(goals.getByText("Travel goal correction")).toBeVisible();
  expect(goals.getByText(displayedAmount(signedGoals.items[1].value))).toBeVisible();
  expect(savings.getByText("Total contributions").nextElementSibling).toHaveTextContent(displayedAmount(signedGoals.total));
  const income = within(await screen.findByRole("region", { name: "Income Breakdown" }));
  const expenses = within(await screen.findByRole("region", { name: "Expenses Breakdown" }));
  expect(await income.findByTestId("active-pie-tooltip")).toHaveTextContent("Ordinary income");
  expect(await expenses.findByTestId("active-pie-tooltip")).toHaveTextContent("Ordinary groceries");
  expect(savings.queryByText("Ordinary groceries")).not.toBeInTheDocument();
  expect(savings.queryByText("Shortfall")).not.toBeInTheDocument();
  expect(savings.queryByTestId("report-pie")).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: duplicateTitle })).not.toBeInTheDocument();
  expect(screen.getAllByRole("list", { name: "Savings goals" })).toHaveLength(1);
  expectGoalsReads(1);
  expect(fetchReport).toHaveBeenCalledTimes(4);
});

it("withholds an expense-shaped savings response and recovers with the signed goal list", async () => {
  const legacy = {
    ...subcategory("legacy", "Legacy expense sentinel", "35.50", 100),
    type: "savingsContributions",
    total: money("35.50"),
  };
  const replies = [success(signedGoals), success(legacy), success(healthyGoals)];
  fetchReport.mockImplementation(async input => {
    const url = new URL(String(input), "https://example.test");
    if (isGoalsRead(url)) {
      const response = replies.shift();
      if (!response) throw new Error("Unexpected savings retry");
      return response;
    }
    if (url.pathname === "/api/reports/spending/breakdown") return success(breakdown("healthy", "Healthy category", 23));
    throw new Error("Unexpected report URL");
  });
  const client = mount(<CategoryBreakdownWidget />);
  const view = within(screen.getByRole("region", { name: "Savings Breakdown" }));
  expect(await view.findByText("Travel goal correction")).toBeVisible();

  refetch(client, goalsKey);
  const alert = within(await view.findByRole("alert"));
  expect(alert.getByRole("heading", { name: "Unable to load breakdown" })).toBeVisible();
  expect(view.queryByText("Legacy expense sentinel")).not.toBeInTheDocument();
  expect(view.queryByText("Travel goal correction")).not.toBeInTheDocument();
  expect(view.queryByRole("list", { name: "Savings goals" })).not.toBeInTheDocument();
  await userEvent.setup().click(alert.getByRole("button", { name: "Try again" }));
  const goals = within(await view.findByRole("list", { name: "Savings goals" }));
  expect(goals.getByText("Emergency goal")).toBeVisible();
  expect(goals.getByText(displayedAmount(healthyGoals.items[0].value))).toBeVisible();
  expect(view.queryByRole("alert")).not.toBeInTheDocument();
  expectGoalsReads(3);
  expect(fetchReport).toHaveBeenCalledTimes(5);
});

it.each([
  { metric: "expense", label: "Rent/Mortgage", groupedBy: undefined },
  { metric: "savingsContributions", label: "Emergency Fund", groupedBy: "goal" },
  { metric: "debt", label: "Car Loan", groupedBy: "liabilityAccount" },
] as const)("renders $metric from the real demo report generator", async ({ metric, label, groupedBy }) => {
  demo.enabled = true;
  const client = mount(<SubcategoryBreakdownWidget metric={metric} title="Demo details" />);
  const view = within(screen.getByRole("region", { name: "Demo details" }));
  expect(await view.findByText(label)).toBeVisible();
  const key = reportKeys.subcategoryBreakdown({ ...sharedParams, type: metric });
  const report = client.getQueryData<ReportsSubcategoryBreakdownResponse & { groupedBy?: string }>(key);
  expect(report).toMatchObject({
    range: { ...range, currency: "ZMW" },
    type: metric,
    total: { currency: "ZMW" },
  });
  expect(report?.groupedBy).toBe(groupedBy);
  const item = report?.items.find((row) => row.label === label);
  expect(item).toMatchObject({
    label,
    parentCategory: { name: label },
    value: { currency: "ZMW" },
  });
  if (!item) throw new Error("Expected a rendered demo row");
  expect(view.getByText(displayedAmount(item.value))).toBeVisible();
  expect(view.queryByText("Amount unavailable")).not.toBeInTheDocument();
  expect(fetchReport).not.toHaveBeenCalled();
});

it.each([
  {
    title: "Expense Details",
    route: "/api/reports/spending/subcategory",
    queryKey: subcategoryKey,
    widget: <SubcategoryBreakdownWidget metric="expense" title="Expense Details" defaultChartType="donut" />,
    initial: subcategory("initial", "Earlier row", "42.50", 42.5),
    updated: subcategory("updated", "Recovered row", "19.25", 19.25),
  },
  {
    title: "Expenses Breakdown",
    route: "/api/reports/spending/breakdown",
    queryKey: pieKeys.expenses,
    widget: <CategoryBreakdownWidget />,
    initial: breakdown("initial", "Earlier row", 42.5),
    updated: breakdown("updated", "Recovered row", 19.25),
  },
] as const)("offers a local retry when $title response omits its items", async ({
  title, route, queryKey, widget, initial, updated,
}) => {
  const replies = [
    success(initial),
    success({ range: initial.range, diagnostic: rawErrorDetail }),
    success(updated),
  ];
  const targetUrls: string[] = [];
  fetchReport.mockImplementation(async input => {
    const href = String(input);
    const url = new URL(href, "https://example.test");
    if (url.pathname === route && url.searchParams.get("type") !== "income") {
      targetUrls.push(href);
      const reply = replies.shift();
      if (!reply) throw new Error("Unexpected breakdown retry");
      return reply;
    }
    if (isGoalsRead(url)) return success(healthyGoals);
    if (url.pathname === "/api/reports/spending/breakdown" && url.searchParams.get("type") === "income") {
      return success(breakdown("healthy", "Healthy category", 23));
    }
    throw new Error("Unexpected report URL");
  });
  const user = userEvent.setup();
  const client = mount(widget);
  const view = within(screen.getByRole("region", { name: title }));
  expect(await view.findByTestId("active-pie-tooltip")).toHaveTextContent("Earlier row");
  refetch(client, queryKey);
  const alert = await view.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load breakdown");
  expect(alert).toHaveTextContent("The report could not be loaded. Try again.");
  expect(alert).not.toHaveTextContent(rawErrorDetail);
  expect(view.queryByText("Earlier row")).not.toBeInTheDocument();
  expect(view.queryByText(/No .*data for this period/)).not.toBeInTheDocument();
  expect(view.queryByTestId("report-pie")).not.toBeInTheDocument();
  if (title === "Expenses Breakdown") {
    const income = within(screen.getByRole("region", { name: "Income Breakdown" }));
    expect(income.getByTestId("active-pie-tooltip")).toHaveTextContent("Healthy category");
  }

  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await view.findByTestId("active-pie-tooltip")).toHaveTextContent("Recovered row");
  expect(view.queryByRole("alert")).not.toBeInTheDocument();
  expect(targetUrls).toHaveLength(3);
  expect(new Set(targetUrls).size).toBe(1);
});
