/** @vitest-environment jsdom */
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { CustomChartConfig, ReportsCustomResponse } from "@shared/reports";
import { invalidateReportsForChange, reportKeys } from "@/hooks/use-reports";
import { protectedFetch } from "@/lib/protected-fetch";
import { CustomChartBuilderModal } from "../CustomChartBuilderModal";
import CustomChartWidget from "../CustomChartWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({ useHousehold: () => ({ data: undefined }) }));
vi.mock("../CustomChartWidget/components/CustomBarChart", () => ({
  CustomBarChart: ({ chartData }: { chartData: ReportsCustomResponse["data"] }) => (
    <div data-testid="custom-chart-points">{JSON.stringify(chartData)}</div>
  ),
}));

const params = {
  chartType: "bar",
  primaryMetric: "expenses",
  secondaryMetric: "income",
  period: "quarterly",
  aggregation: "sum",
  from: "2025-01-01",
  to: "2025-12-31",
} as const;
const config: CustomChartConfig = {
  id: "quarterly",
  name: "Quarterly spending",
  chartType: params.chartType,
  primaryMetric: params.primaryMetric,
  secondaryMetric: params.secondaryMetric,
  period: params.period,
  aggregation: params.aggregation,
  order: 0,
};
const key = reportKeys.custom(params);
const fetchReport = vi.mocked(protectedFetch);
const chartPoints = "custom-chart-points";
const emptyCopy = "No data for this chart";
const waitingCopy = /Waiting for a connection/i;
const errorCopy = "Unable to load custom chart";
const privateDetail = "Internal report diagnostic";
const oldPoints = [{ label: "Earlier quarter", primary: 912.34, secondary: 789.12 }];
const newPoints = [{ label: "Current quarter", primary: 0, secondary: 0 }];

function success(data: ReportsCustomResponse["data"]) {
  const totals = { primary: data[0]?.primary ?? 0, secondary: data[0]?.secondary ?? 0 };
  return Response.json({ success: true, data: { config, data, totals } });
}

function refusal(status: number, code: string) {
  return Response.json({ success: false, error: { code, message: privateDetail } }, { status });
}

let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchReport.mockImplementation(async input => { throw new Error(`Unexpected custom chart read: ${input}`); });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(wasOnline);
});

function mount(children: ReactNode = <CustomChartWidget config={config} />) {
  const { hook, searchHook } = memoryLocation({ path: "/reports?year=2025" });
  return render(
    <QueryClientProvider client={client}>
      <Router hook={hook} searchHook={searchHook}>{children}</Router>
    </QueryClientProvider>,
  );
}

function expectReads(count: number) {
  expect(fetchReport).toHaveBeenCalledTimes(count);
  for (const [input, init] of fetchReport.mock.calls) {
    const url = new URL(String(input), "https://example.test");
    expect(url.pathname).toBe("/api/reports/custom");
    expect(Object.fromEntries(url.searchParams)).toEqual(params);
    expect(init?.method ?? "GET").toBe("GET");
  }
}

function expectWithheld() {
  expect(screen.queryByTestId(chartPoints)).not.toBeInTheDocument();
  expect(screen.queryByText(emptyCopy)).not.toBeInTheDocument();
}

function refresh() {
  act(() => { void client.invalidateQueries({ queryKey: key, exact: true }); });
}

it("revalidates a warm chart on remount and withholds its earlier values until success", async () => {
  const current = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(oldPoints)).mockReturnValueOnce(current.promise);
  const first = mount();
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(oldPoints));
  first.unmount();

  mount();
  expectWithheld();
  await waitFor(() => expectReads(2));
  expect(client.getQueryData(key)).toMatchObject({ data: oldPoints });
  expectWithheld();

  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expect(screen.queryByText(emptyCopy)).not.toBeInTheDocument();
  expectReads(2);
});

it("withdraws invalidated values without a background read and recovers on explicit retry", async () => {
  const current = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(oldPoints)).mockReturnValueOnce(current.promise);
  mount();
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(oldPoints));

  await act(async () => {
    await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
  });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(errorCopy);
  expectWithheld();
  expect(client.getQueryData(key)).toMatchObject({ data: oldPoints });
  expectReads(1);

  await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expectReads(2));
  expectWithheld();
  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expectReads(2);
});

it("discards a late first response after invalidation without refetch and waits for explicit retry", async () => {
  const earlier = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise);
  mount();
  await waitFor(() => expectReads(1));

  await act(async () => {
    await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
  });
  await act(async () => earlier.resolve(success(oldPoints)));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(errorCopy);
  expectWithheld();
  expect(client.getQueryData(key)).toBeUndefined();
  expectReads(1);

  await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expectReads(2));
  expectWithheld();
  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expectReads(2);
});

it.each(["transaction", "account", "category"] as const)("replaces the pending first read after a %s change", async change => {
  const earlier = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise);
  mount();
  await waitFor(() => expectReads(1));
  const earlierSignal = fetchReport.mock.calls[0][1]?.signal;

  act(() => invalidateReportsForChange(client, change));
  await waitFor(() => expectReads(2));
  expect(earlierSignal?.aborted).toBe(true);
  expectWithheld();
  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));

  await act(async () => earlier.resolve(success(oldPoints)));
  expect(screen.getByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expect(client.getQueryData(key)).toMatchObject({ data: newPoints });
  expectReads(2);
});

it("replaces a pending replacement read after a second transaction change", async () => {
  const initial = Promise.withResolvers<Response>();
  const replacement = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(initial.promise)
    .mockReturnValueOnce(replacement.promise)
    .mockReturnValueOnce(current.promise);
  mount();
  await waitFor(() => expectReads(1));

  act(() => invalidateReportsForChange(client, "transaction"));
  await waitFor(() => expectReads(2));
  expect(fetchReport.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const replacementSignal = fetchReport.mock.calls[1][1]?.signal;
  expect(replacementSignal?.aborted).toBe(false);

  act(() => invalidateReportsForChange(client, "transaction"));
  await waitFor(() => expectReads(3));
  expect(replacementSignal?.aborted).toBe(true);
  expectWithheld();
  expect(client.getQueryData(key)).toBeUndefined();

  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));

  const replacementPoints = [{ label: "Superseded quarter", primary: 23.45, secondary: 67.89 }];
  for (const [pending, points] of [[replacement, replacementPoints], [initial, oldPoints]] as const) {
    await act(async () => pending.resolve(success(points)));
    expect(screen.getByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
    expect(client.getQueryData(key)).toMatchObject({ data: newPoints });
  }
  expectReads(3);
});

it.each(["first load", "refresh"] as const)("waits while %s is offline and shows empty only after success", async state => {
  const current = Promise.withResolvers<Response>();
  const warm = state === "refresh";
  if (warm) {
    fetchReport.mockResolvedValueOnce(success(oldPoints));
    mount();
    expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(oldPoints));
  }
  fetchReport.mockReturnValueOnce(current.promise);

  act(() => onlineManager.setOnline(false));
  if (warm) refresh();
  else mount();

  expect(await screen.findByRole("status")).toHaveTextContent(waitingCopy);
  expectWithheld();
  expectReads(warm ? 1 : 0);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectReads(warm ? 2 : 1));
  expectWithheld();
  await act(async () => current.resolve(success([])));
  expect(await screen.findByText(emptyCopy)).toBeVisible();
  expect(screen.queryByText(waitingCopy)).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByTestId(chartPoints)).not.toBeInTheDocument();
  expectReads(warm ? 2 : 1);
});

it.each(["focus", "reconnect"] as const)("supersedes a pending chart read on %s", async event => {
  const earlier = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise);
  if (event === "focus") focusManager.setFocused(false);
  mount();
  await waitFor(() => expectReads(1));
  const earlierSignal = fetchReport.mock.calls[0][1]?.signal;

  act(() => {
    if (event === "focus") focusManager.setFocused(true);
    else {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    }
  });
  await waitFor(() => expectReads(2));
  expect(earlierSignal?.aborted).toBe(true);
  expectWithheld();

  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  // Simulate a response that still arrives after the transport was aborted.
  await act(async () => earlier.resolve(success(oldPoints)));
  expect(screen.getByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expect(client.getQueryData(key)).toMatchObject({ data: newPoints });
  expectReads(2);
});

it.each([
  { reason: "403 refusal", fail: () => refusal(403, "FORBIDDEN") },
  { reason: "network failure", fail: () => { throw new TypeError(privateDetail); } },
  { reason: "missing point array", fail: () => Response.json({ success: true, data: { config, totals: { primary: 0 } } }) },
  { reason: "malformed point array", fail: () => Response.json({ success: true, data: { config, data: {}, totals: { primary: 0 } } }) },
  { reason: "missing comparison value", fail: () => success([{ label: "Incomplete quarter", primary: 34 }]) },
])("withholds chart values after $reason and retries the same configuration", async ({ fail }) => {
  const failed = Promise.withResolvers<void>();
  const current = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(oldPoints))
    .mockImplementationOnce(async () => { await failed.promise; return fail(); })
    .mockReturnValueOnce(current.promise);
  mount();
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(oldPoints));

  refresh();
  await waitFor(() => expectReads(2));
  await waitFor(expectWithheld);
  await act(async () => failed.resolve());
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(errorCopy);
  expect(alert).not.toHaveTextContent(privateDetail);
  expectWithheld();

  await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expectReads(3));
  expectWithheld();
  await act(async () => current.resolve(success(newPoints)));
  expect(await screen.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expectReads(3);
});

it("recovers a refused Live Preview without saving or discarding the builder draft", async () => {
  fetchReport.mockResolvedValueOnce(success(oldPoints))
    .mockResolvedValueOnce(refusal(422, "FINANCIAL_DATA_UNAVAILABLE"))
    .mockResolvedValueOnce(success(newPoints));
  const widget = mount();
  await screen.findByTestId(chartPoints);
  widget.unmount();

  const save = vi.fn();
  mount(<CustomChartBuilderModal open onOpenChange={vi.fn()} onSave={save} initialConfig={config} />);
  const builder = within(await screen.findByRole("dialog", { name: "Edit Custom Chart" }));
  const name = builder.getByRole("textbox", { name: "Chart Name" });
  fireEvent.change(name, { target: { value: "New chart name" } });
  const preview = within(builder.getByRole("region", { name: "New chart name" }));
  const alert = await preview.findByRole("alert");
  expect(alert).toHaveTextContent(errorCopy);
  expectWithheld();
  expectReads(2);

  await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await preview.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(newPoints));
  expect(name).toHaveValue("New chart name");
  expect(save).not.toHaveBeenCalled();
  expectReads(3);
});
