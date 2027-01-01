/** @vitest-environment jsdom */
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { reportKeys, REPORT_STALE_TIMES } from "@/hooks/use-reports";
import { useCategories } from "@/hooks/use-settings";
import { protectedFetch } from "@/lib/protected-fetch";
import { SubcategoryBreakdownWidget } from "../SubcategoryBreakdownWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));
vi.mock("wouter", async original => ({
  ...await original<typeof import("wouter")>(), useSearch: () => "year=2026",
}));
vi.mock("@/hooks/use-settings", async original => ({
  ...await original<typeof import("@/hooks/use-settings")>(),
  useCategories: vi.fn(() => ({ data: { groups: [{ id: "food", name: "Food", isArchived: false }] } })),
}));

const range = { from: "2026-01-01", to: "2026-12-31" };
const timezone = "Africa/Lusaka";
const fetchReport = vi.mocked(protectedFetch);
const rawRefusal = "Internal annual activity restriction";
const waiting = "Waiting for a connection to load this report.";
const oldAmount = /^€\s?47\.25$/;
const targets = [
  { metric: "debt", title: "Debt Repayments", groupedBy: "liabilityAccount", list: "Liability accounts",
    total: "Total repayments", priorLabel: "Previous card", currentLabel: "Current loan", empty: "No debt repayments for this period.",
    currentAmount: "19.43", formattedAmount: /^€\s?19\.43$/ },
  { metric: "savingsContributions", title: "Savings Contributions", groupedBy: "goal", list: "Savings goals",
    total: "Total contributions", priorLabel: "Previous goal", currentLabel: "Current goal correction", empty: "No savings contributions for this period.",
    currentAmount: "-19.43", formattedAmount: /^-€\s?19\.43$/ },
] as const;

type Metric = ReportsSubcategoryBreakdownResponse["type"];
type Target = (typeof targets)[number];
type View = ReturnType<typeof within>;

function breakdown(type: Metric, label: string, amount: string): ReportsSubcategoryBreakdownResponse {
  const groupedBy = targets.find(target => target.metric === type)?.groupedBy;
  const value = { amount, currency: "EUR" };
  return {
    type, range: { ...range, currency: value.currency }, total: value,
    ...(groupedBy ? { groupedBy } : {}),
    items: [{ id: "visible-row", label, value, percent: 100 }],
  };
}

const success = (data: ReportsSubcategoryBreakdownResponse) => Response.json({ success: true, data });
const refused = () => Response.json({
  success: false, error: { code: "FORBIDDEN", message: rawRefusal },
}, { status: 403 });
const params = (type: Metric, groupId?: string) => ({ ...range, timezone, type, ...(groupId ? { groupId } : {}) });

let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchReport.mockImplementation(async input => { throw new Error(`Unexpected activity request: ${input}`); });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
  vi.mocked(useCategories).mockClear();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(wasOnline);
});

function mount(metric: Metric, title: string, groupId?: string) {
  const mounted = render(<QueryClientProvider client={client}>
    <SubcategoryBreakdownWidget metric={metric} groupId={groupId} />
  </QueryClientProvider>);
  return { ...mounted, view: within(screen.getByRole("region", { name: title })) };
}

function expectRequests(type: Metric, count: number, groupId?: string) {
  expect(fetchReport).toHaveBeenCalledTimes(count);
  for (const [input, options] of fetchReport.mock.calls) {
    const url = new URL(String(input), "https://example.test");
    expect(url.pathname).toBe("/api/reports/spending/subcategory");
    expect(Object.fromEntries(url.searchParams)).toEqual(params(type, groupId));
    expect(options?.method ?? "GET").toBe("GET");
  }
}

function expectWithheld(view: View, target: Target) {
  expect(view.queryByText(target.priorLabel)).not.toBeInTheDocument();
  expect(view.queryByText(oldAmount)).not.toBeInTheDocument();
  expect(view.queryByText(target.total)).not.toBeInTheDocument();
  expect(view.queryByRole("list", { name: target.list })).not.toBeInTheDocument();
  expect(view.queryByText(target.empty)).not.toBeInTheDocument();
}

async function expectActivity(view: View, target: Target, label: string, amount: RegExp) {
  const list = within(await view.findByRole("list", { name: target.list }));
  expect(list.getByText(label)).toBeVisible();
  expect(list.getByText(amount)).toBeVisible();
  expect(view.getByText(target.total).nextElementSibling).toHaveTextContent(amount);
}

describe.each(targets)("$title freshness", (target) => {
  const { metric, title, priorLabel, currentLabel, currentAmount, formattedAmount } = target;
  const key = reportKeys.subcategoryBreakdown(params(metric));
  const prior = breakdown(metric, priorLabel, "47.25");
  const current = breakdown(metric, currentLabel, currentAmount);

  it("rechecks a recent cached result on remount before showing any amount", async () => {
    const refresh = Promise.withResolvers<Response>();
    fetchReport.mockResolvedValueOnce(success(prior)).mockReturnValueOnce(refresh.promise);
    const first = mount(metric, title);
    await expectActivity(first.view, target, priorLabel, oldAmount);
    first.unmount();
    expect(client.getQueryData(key)).toEqual(prior);
    const updatedAt = client.getQueryState(key)?.dataUpdatedAt ?? 0;
    expect(Date.now() - updatedAt).toBeLessThan(REPORT_STALE_TIMES.spendingBreakdown);

    const { view } = mount(metric, title);
    expectWithheld(view, target);
    await waitFor(() => expectRequests(metric, 2));
    expectWithheld(view, target);

    await act(async () => refresh.resolve(success(current)));
    await expectActivity(view, target, currentLabel, formattedAmount);
    expect(view.queryByText(priorLabel)).not.toBeInTheDocument();
    expect(client.getQueryData(key)).toEqual(current);
    expect(useCategories).not.toHaveBeenCalled();
    expectRequests(metric, 2);
  });

  it("withholds the cached result through offline remount and refusal, then retries the same report", async () => {
    const denied = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    fetchReport.mockResolvedValueOnce(success(prior))
      .mockReturnValueOnce(denied.promise).mockReturnValueOnce(retry.promise);
    const first = mount(metric, title);
    await expectActivity(first.view, target, priorLabel, oldAmount);
    first.unmount();
    onlineManager.setOnline(false);

    const { view } = mount(metric, title);
    expect(await view.findByRole("status")).toHaveTextContent(waiting);
    expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
    expect(client.getQueryData(key)).toEqual(prior);
    expectWithheld(view, target);
    expectRequests(metric, 1);

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expectRequests(metric, 2));
    await waitFor(() => expect(view.queryByText(waiting)).not.toBeInTheDocument());
    expectWithheld(view, target);
    await act(async () => denied.resolve(refused()));
    const alert = within(await view.findByRole("alert"));
    expect(alert.getByRole("heading", { name: "Unable to load breakdown" })).toBeVisible();
    expect(alert.getByText("You don't have permission to do this in this household.")).toBeVisible();
    expect(view.queryByText(rawRefusal)).not.toBeInTheDocument();
    expectWithheld(view, target);

    await userEvent.setup().click(alert.getByRole("button", { name: "Try again" }));
    await waitFor(() => expectRequests(metric, 3));
    expectWithheld(view, target);
    await act(async () => retry.resolve(success(current)));
    await expectActivity(view, target, currentLabel, formattedAmount);
    expect(view.queryByRole("alert")).not.toBeInTheDocument();
    expect(view.queryByText(priorLabel)).not.toBeInTheDocument();
    expect(client.getQueryData(key)).toEqual(current);
    expectRequests(metric, 3);
  });

  it("replaces a pending read on focus and ignores the earlier answer even if it arrives last", async () => {
    const earlier = Promise.withResolvers<Response>();
    const focused = Promise.withResolvers<Response>();
    fetchReport.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(focused.promise);
    focusManager.setFocused(false);
    const { view } = mount(metric, title);
    await waitFor(() => expectRequests(metric, 1));
    const firstSignal = fetchReport.mock.calls[0][1]?.signal;

    act(() => focusManager.setFocused(true));
    await waitFor(() => expectRequests(metric, 2));
    expect(firstSignal?.aborted).toBe(true);
    expectWithheld(view, target);
    await act(async () => focused.resolve(success(current)));
    await expectActivity(view, target, currentLabel, formattedAmount);
    // The transport can still resolve after cancellation.
    await act(async () => earlier.resolve(success(prior)));
    await expectActivity(view, target, currentLabel, formattedAmount);
    expect(view.queryByText(priorLabel)).not.toBeInTheDocument();
    expect(view.queryByText(oldAmount)).not.toBeInTheDocument();
    expect(client.getQueryData(key)).toEqual(current);
    expectRequests(metric, 2);
  });
});

it("rechecks an existing expense subcategory without losing the selected group", async () => {
  const oldLabel = "Previous groceries";
  const newLabel = "Current groceries";
  const refresh = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(breakdown("expense", oldLabel, "47.25")))
    .mockReturnValueOnce(refresh.promise);
  const first = mount("expense", "Expense Subcategories", "food");
  expect(await first.view.findByText(oldLabel)).toBeVisible();
  expect(first.view.getByText(oldAmount)).toBeVisible();
  first.unmount();

  const { view } = mount("expense", "Expense Subcategories", "food");
  expect(view.queryByText(oldLabel)).not.toBeInTheDocument();
  expect(view.queryByText(oldAmount)).not.toBeInTheDocument();
  await waitFor(() => expectRequests("expense", 2, "food"));
  await act(async () => refresh.resolve(success(breakdown("expense", newLabel, "11.40"))));
  expect(await view.findByText(newLabel)).toBeVisible();
  expect(view.getByText(/^€\s?11\.40$/)).toBeVisible();
  expect(view.queryByText(oldLabel)).not.toBeInTheDocument();
  expectRequests("expense", 2, "food");
});
