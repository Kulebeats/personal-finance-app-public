/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { reportKeys } from "@/hooks/use-reports";
import { useCategories } from "@/hooks/use-settings";
import { protectedFetch } from "@/lib/protected-fetch";
import { SubcategoryBreakdownWidget } from "../SubcategoryBreakdownWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()), USE_MOCK_DATA: false,
}));
vi.mock("wouter", async importOriginal => ({
  ...(await importOriginal<typeof import("wouter")>()), useSearch: () => "year=2026",
}));
vi.mock("@/hooks/use-settings", async importOriginal => ({
  ...(await importOriginal<typeof import("@/hooks/use-settings")>()),
  useCategories: vi.fn(() => ({ data: { groups: [] } })),
}));

type Metric = "savingsContributions" | "debt";

const range = { from: "2026-01-01", to: "2026-12-31" };
const timezone = "Africa/Lusaka";
const fetchReport = vi.mocked(protectedFetch);
const clients: QueryClient[] = [];
const debtKey = reportKeys.subcategoryBreakdown({ ...range, timezone, type: "debt" });
const money = (amount: string, currency = "EUR") => ({ amount, currency });
const item = (id: string, label: string, amount: string) => ({ id, label, value: money(amount) });
const success = (data: unknown) => Response.json({ success: true, data });

function report(type: Metric, total: string, items: ReturnType<typeof item>[]) {
  return {
    type, range: { ...range, currency: "EUR" }, total: money(total), items,
    groupedBy: type === "savingsContributions" ? "goal" : "liabilityAccount",
  };
}

function mount(metric: Metric, title?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(<QueryClientProvider client={client}>
    <SubcategoryBreakdownWidget metric={metric} title={title} groupId="irrelevant-group" defaultChartType="donut" />
  </QueryClientProvider>);
  return client;
}

function expectTargetRequests(type: Metric, count: number) {
  expect(useCategories).not.toHaveBeenCalled();
  expect(fetchReport).toHaveBeenCalledTimes(count);
  for (const [input, options] of fetchReport.mock.calls) {
    const url = new URL(String(input), "https://example.test");
    expect(url.pathname).toBe("/api/reports/spending/subcategory");
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...range, type, timezone });
    expect(options?.method ?? "GET").toBe("GET");
  }
}

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  fetchReport.mockReset();
  vi.mocked(useCategories).mockClear();
});

it("shows exact signed contributions and a genuine zero total without category or chart controls", async () => {
  fetchReport.mockResolvedValueOnce(success(report("savingsContributions", "0.00", [
    item("1", "Emergency goal", "9007199254740993.27"),
    item("2", "Corrected goal", "-9007199254740993.27"),
    item("3", "Zero contribution", "0.00"),
  ])));
  mount("savingsContributions", "Configured contributions title");
  const widget = screen.getByRole("region", { name: "Configured contributions title" });
  const view = within(widget);
  const goals = within(await view.findByRole("list", { name: "Savings goals" }));
  const entries = goals.getAllByRole("listitem");
  const expected = [
    ["Emergency goal", /^€\s?9,007,199,254,740,993\.27$/],
    ["Corrected goal", /^-€\s?9,007,199,254,740,993\.27$/],
    ["Zero contribution", /^€\s?0\.00$/],
  ] as const;
  expect(entries).toHaveLength(expected.length);
  expected.forEach(([label, amount], index) => {
    const entry = within(entries[index]);
    expect(entry.getByText(label)).toBeVisible();
    expect(entry.getByText(amount)).toBeVisible();
  });
  expect(view.getByText("Total contributions").nextElementSibling).toHaveTextContent(/^€\s?0\.00$/);
  expect(view.queryByText(/No savings contributions/)).not.toBeInTheDocument();
  expect(view.queryByRole("combobox")).not.toBeInTheDocument();
  expect(view.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(view.queryByRole("button", { name: "Widget options" })).not.toBeInTheDocument();
  expect(widget.querySelector("[data-chart]")).toBeNull();
  expectTargetRequests("savingsContributions", 1);
});

it.each([
  { description: "missing grouping", overrides: { groupedBy: undefined } },
  { description: "wrong grouping", overrides: { groupedBy: "goal" } },
  { description: "wrong metric", overrides: { type: "expense" } },
  { description: "malformed money", overrides: { total: money("12.34", "USD") } },
  { description: "a one-cent total mismatch", overrides: { total: money("99.98") } },
])("withholds the prior debt result after a refresh with $description and retries locally", async ({ overrides }) => {
  const first = report("debt", "9007199254740993.27", [item("old", "Previous card", "9007199254740993.27")]);
  const legacy = report("debt", "99.99", [item("bad", "Legacy expense row", "99.99")]);
  const recovered = report("debt", "19.25", [item("new", "Current loan", "19.25")]);
  const response = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(first))
    .mockResolvedValueOnce(success({ ...legacy, ...overrides }))
    .mockReturnValueOnce(response.promise);
  const client = mount("debt");
  const view = within(screen.getByRole("region", { name: "Debt Repayments" }));
  const oldAccounts = within(await view.findByRole("list", { name: "Liability accounts" }));
  expect(oldAccounts.getByText("Previous card")).toBeVisible();
  expect(oldAccounts.getByText(/^€\s?9,007,199,254,740,993\.27$/)).toBeVisible();
  expect(view.getByText("Total repayments").nextElementSibling).toHaveTextContent(/^€\s?9,007,199,254,740,993\.27$/);

  await act(async () => { await client.refetchQueries({ queryKey: debtKey, exact: true }); });
  const alert = within(await view.findByRole("alert"));
  expect(alert.getByRole("heading", { name: "Unable to load breakdown" })).toBeVisible();
  expect(alert.getByText("The report could not be loaded. Try again.")).toBeVisible();
  expect(view.queryByText("Previous card")).not.toBeInTheDocument();
  expect(view.queryByText("Legacy expense row")).not.toBeInTheDocument();
  expect(view.queryByRole("list", { name: "Liability accounts" })).not.toBeInTheDocument();
  expect(view.queryByText(/No debt repayments/)).not.toBeInTheDocument();

  await userEvent.setup().click(alert.getByRole("button", { name: "Try again" }));
  await waitFor(() => expectTargetRequests("debt", 3));
  expect(view.queryByText("Previous card")).not.toBeInTheDocument();
  await act(async () => response.resolve(success(recovered)));
  const accounts = within(await view.findByRole("list", { name: "Liability accounts" }));
  expect(accounts.getByText("Current loan")).toBeVisible();
  expect(accounts.getByText(/^€\s?19\.25$/)).toBeVisible();
  expect(view.getByText("Total repayments").nextElementSibling).toHaveTextContent(/^€\s?19\.25$/);
  expect(view.queryByRole("alert")).not.toBeInTheDocument();
});

it("holds prior repayments from the paused view and resumes the same read when online", async () => {
  const wasOnline = onlineManager.isOnline();
  act(() => onlineManager.setOnline(true));
  try {
    const prior = report("debt", "42.50", [item("prior", "Previous card", "42.50")]);
    const next = report("debt", "19.25", [item("next", "Current loan", "19.25")]);
    const response = Promise.withResolvers<Response>();
    fetchReport.mockResolvedValueOnce(success(prior)).mockReturnValueOnce(response.promise);
    const client = mount("debt");
    const view = within(screen.getByRole("region", { name: "Debt Repayments" }));
    expect(await view.findByText("Previous card")).toBeVisible();

    act(() => {
      onlineManager.setOnline(false);
      void client.refetchQueries({ queryKey: debtKey, exact: true });
    });
    expect(await view.findByRole("status")).toHaveTextContent("Waiting for a connection to load this report.");
    expect(client.getQueryState(debtKey)?.fetchStatus).toBe("paused");
    expect(client.getQueryData(debtKey)).toEqual(prior);
    expect(view.queryByText("Previous card")).not.toBeInTheDocument();
    expect(view.queryByText("Total repayments")).not.toBeInTheDocument();
    expect(view.queryByRole("list", { name: "Liability accounts" })).not.toBeInTheDocument();
    expect(view.queryByRole("alert")).not.toBeInTheDocument();
    expectTargetRequests("debt", 1);

    act(() => onlineManager.setOnline(true));
    await waitFor(() => {
      expectTargetRequests("debt", 2);
      expect(view.queryByText("Waiting for a connection to load this report.")).not.toBeInTheDocument();
    });
    expect(view.queryByText("Previous card")).not.toBeInTheDocument();
    await act(async () => response.resolve(success(next)));
    expect(await view.findByText("Current loan")).toBeVisible();
    expect(view.getByText("Total repayments").nextElementSibling).toHaveTextContent(/^€\s?19\.25$/);
  } finally {
    act(() => onlineManager.setOnline(wasOnline));
  }
});

it("keeps a refused read distinct from a confirmed empty repayment report", async () => {
  fetchReport.mockResolvedValueOnce(Response.json({
    success: false, error: { code: "FORBIDDEN", message: "Private response sentinel" },
  }, { status: 403 })).mockResolvedValueOnce(success(report("debt", "0.00", [])));
  mount("debt");
  const view = within(screen.getByRole("region", { name: "Debt Repayments" }));
  const alert = within(await view.findByRole("alert"));
  expect(alert.getByText("You don't have permission to do this in this household.")).toBeVisible();
  expect(view.queryByText("Private response sentinel")).not.toBeInTheDocument();
  expect(view.queryByText(/No debt repayments/)).not.toBeInTheDocument();
  expect(view.queryByText("Total repayments")).not.toBeInTheDocument();
  await userEvent.setup().click(alert.getByRole("button", { name: "Try again" }));
  expect(await view.findByText("No debt repayments for this period.")).toBeVisible();
  expect(view.getByText("Total repayments").nextElementSibling).toHaveTextContent(/^€\s?0\.00$/);
  expect(view.queryByRole("alert")).not.toBeInTheDocument();
  expectTargetRequests("debt", 2);
});
