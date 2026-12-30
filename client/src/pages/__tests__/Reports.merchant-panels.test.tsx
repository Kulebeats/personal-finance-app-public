import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import {
  breakdownPath, cafeId, categories, emptyCategories, expectSigned, json, merchantTable, month, mount,
  newCategories, privateDetail, refuse, reportKeys, timezone, trend, trendPath, xId, year, type HttpCall,
} from "./merchantPanelsFixture";

type Panel = "category" | "trend";
const categoryPlot = "Merchant category plot";
const trendPlot = "Merchant trend plot";
const noCategories = /no (?:merchant )?category data/i;
const noTrend = /no trend data for this range/i;
const plotName = (panel: Panel) => panel === "category" ? categoryPlot : trendPlot;
const plot = (panel: Panel) => screen.findByRole("region", { name: plotName(panel) });

function expectWithheld(panel: Panel) {
  expect(screen.queryByRole("region", { name: plotName(panel) })).not.toBeInTheDocument();
  expect(screen.queryByText(panel === "category" ? noCategories : noTrend)).not.toBeInTheDocument();
  if (panel === "category") expect(screen.queryByRole("columnheader", { name: "Merchant Category" })).not.toBeInTheDocument();
  expect(merchantTable().getByRole("row", { name: /^x\b/ })).toBeVisible();
}

async function expectError(panel: Panel) {
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(panel === "category" ? /categor/i : /trend/i);
  expect(alert).not.toHaveTextContent(privateDetail);
  expectWithheld(panel);
}

async function expectCategoryData() {
  expect(await plot("category")).toHaveTextContent("Dining");
  const table = screen.getByRole("columnheader", { name: "Merchant Category" }).closest("table");
  if (!table) throw new Error("Missing category table");
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map(row => within(row).getAllByRole("cell")[0].textContent)).toEqual(["Dining", "  "]);
}

async function expectTrend(date: string, amount: string, label = "x") {
  const chart = await plot("trend");
  expect(within(chart).getByRole("list", { name: "Trend dates" })).toHaveTextContent(new RegExp(`^${date}$`));
  expect(within(chart).getByRole("list", { name: "Trend amounts" })).toHaveTextContent(new RegExp(`^${amount}$`));
  expect(chart.closest("[data-fixture-labels]")).toHaveAttribute("data-fixture-labels", label);
}

function expectRetry(calls: HttpCall[], panel: Panel, merchantId = xId) {
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call.method).toBe("GET");
  expect(call.url.pathname).toBe(panel === "category" ? breakdownPath : trendPath);
  const actual = Object.fromEntries(call.url.searchParams);
  // Both absent and explicit comparison none describe the same selected trend.
  if (panel === "trend") {
    expect(actual.compare ?? "none").toBe("none");
    delete actual.compare;
  }
  expect(actual).toEqual({ ...month, timezone, ...(panel === "category"
    ? { groupBy: "merchantCategory", limit: "12" } : { interval: "month", merchantId }) });
  expectSigned(call);
}

const retryButton = () => screen.findByRole("button", { name: /retry|try again/i });

function refresh(view: ReturnType<typeof mount>, panel: Panel) {
  return act(async () => {
    void view.queryClient.invalidateQueries({ predicate: ({ queryKey }) => {
      const [root, report, name, query] = queryKey;
      if (root !== "reports" || report !== "spending" || !query || typeof query !== "object") return false;
      return panel === "category" ? name === "breakdown" && "groupBy" in query && query.groupBy === "merchantCategory"
        : name === "trend" && "merchantId" in query && query.merchantId === xId;
    } });
  });
}

it("keeps a merchant named x on its real dates and ignores the cached dashboard year for No merchant", async () => {
  const view = mount();
  const broad = reportKeys.spendingTrend({ ...year, interval: "month", timezone, compare: undefined });
  view.queryClient.setQueryData(broad, trend("9999.00", year));
  await view.open();
  await expectTrend(month.from, "24");
  await expectCategoryData();
  await view.user.click(screen.getByRole("combobox", { name: "Date range" }));
  await view.user.click(await screen.findByRole("option", { name: "This year" }));
  await expectTrend(year.from, "24");
  const before = view.calls.length;
  await view.user.click(merchantTable().getByRole("row", { name: /^No merchant/ }));
  expectWithheld("trend");
  expect(screen.getByText(/trend is unavailable for spending without a merchant/i)).toBeVisible();
  expect(screen.queryByText("9999")).not.toBeInTheDocument();
  expect(view.queryClient.getQueryData(broad)).toEqual(trend("9999.00", year));
  expect(view.calls.slice(before).filter(call => call.url.pathname === trendPath)).toEqual([]);
  const requests = view.calls.filter(call => call.url.pathname === trendPath);
  expect(requests.map(call => call.url.searchParams.get("merchantId"))).toEqual([xId, xId]);
  for (const request of requests) expectSigned(request);
});

const coldCases = [
  { panel: "category", mode: "refused", response: () => refuse(503) },
  { panel: "category", mode: "malformed", response: () => json({ ...categories(), items: { placeholder: true } }) },
  { panel: "trend", mode: "refused", response: () => refuse(503) },
  { panel: "trend", mode: "malformed", response: () => json({ ...trend("24.00"), series: [
    { date: month.from, current: { amount: "24.00", currency: "USD" } },
  ] }) },
] as const;

it.each(coldCases)("recovers only the $panel after a $mode first read into a confirmed empty panel", async ({ panel, response }) => {
  const view = mount(panel === "category" ? { readCategory: response } : { readTrend: response });
  await view.open();
  await expectError(panel);
  if (panel === "category") await expectTrend(month.from, "24");
  else await expectCategoryData();
  const held = Promise.withResolvers<Response>();
  (panel === "category" ? view.category : view.selected).mockReturnValueOnce(held.promise);
  const empty = panel === "category" ? json(emptyCategories()) : json({ ...trend("0.00"), series: [] });
  const before = view.calls.length;
  try {
    await view.user.click(await retryButton());
    await waitFor(() => expect(view.calls.length).toBeGreaterThan(before));
    expectRetry(view.calls.slice(before), panel);
    expectWithheld(panel);
  } finally {
    await act(async () => { held.resolve(empty); });
  }
  expect(await screen.findByText(panel === "category" ? noCategories : noTrend)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  if (panel === "category") await expectTrend(month.from, "24");
  else await expectCategoryData();
});

it("withdraws category pie and table after a warm refusal and preserves the filtered export", async () => {
  const view = mount();
  await view.open();
  await expectCategoryData();
  await expectTrend(month.from, "24");
  await view.user.type(screen.getByRole("textbox", { name: "Filter merchants" }), "x");
  await view.user.tab();
  const warm = Promise.withResolvers<Response>();
  view.category.mockReturnValueOnce(warm.promise);
  try {
    await refresh(view, "category");
    await waitFor(() => expect(view.category).toHaveBeenCalledTimes(2));
    await expectCategoryData();
  } finally {
    await act(async () => { warm.resolve(refuse(403)); });
  }
  await expectError("category");
  await expectTrend(month.from, "24");
  expect(screen.getByRole("textbox", { name: "Filter merchants" })).toHaveValue("x");
  const action = await view.exportMenu();
  expect(action).not.toHaveAttribute("aria-disabled");
  await view.user.click(action);
  await waitFor(() => expect(view.save).toHaveBeenCalledTimes(1));
  const posted = view.calls.filter(call => call.method === "POST");
  expect(posted).toHaveLength(1);
  expectSigned(posted[0]);
  expect(JSON.parse(posted[0].init?.body as string)).toMatchObject({ merchantViewIds: [xId], merchantViewPercentBase: "selected" });
  await waitFor(() => expect(view.calls.some(call => call.method === "GET" && call.url.pathname === "/api/reports/exports")).toBe(true));
  await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));

  const replacement = Promise.withResolvers<Response>();
  view.category.mockReturnValueOnce(replacement.promise);
  const before = view.calls.length;
  try {
    await view.user.click(await retryButton());
    await waitFor(() => expect(view.category).toHaveBeenCalledTimes(3));
    expectRetry(view.calls.slice(before), "category");
    expectWithheld("category");
    await expectTrend(month.from, "24");
  } finally {
    await act(async () => { replacement.resolve(json(newCategories())); });
  }
  expect(await plot("category")).toHaveTextContent("Coffee & cake");
  expect(await screen.findByRole("row", { name: /^Coffee & cake/ })).toHaveTextContent(/11\.25/);
  expect(screen.queryByRole("row", { name: /^Dining/ })).not.toBeInTheDocument();
  expect(view.selected).toHaveBeenCalledTimes(1);
});

it("does not let a pending retry restore a refused trend after selection changes", async () => {
  const view = mount();
  await view.open();
  await expectTrend(month.from, "24");
  const warm = Promise.withResolvers<Response>();
  view.selected.mockReturnValueOnce(warm.promise);
  try {
    await refresh(view, "trend");
    await waitFor(() => expect(view.selected).toHaveBeenCalledTimes(2));
    await expectTrend(month.from, "24");
  } finally {
    await act(async () => { warm.resolve(refuse(403)); });
  }
  await expectError("trend");
  await expectCategoryData();

  const stale = Promise.withResolvers<Response>();
  view.selected.mockReturnValueOnce(stale.promise);
  const before = view.calls.length;
  try {
    await view.user.click(await retryButton());
    await waitFor(() => expect(view.selected).toHaveBeenCalledTimes(3));
    expectRetry(view.calls.slice(before), "trend");
    expectWithheld("trend");
    await view.user.click(merchantTable().getByRole("row", { name: /^Juniper Cafe/ }));
    await expectTrend(month.from, "46", "Juniper Cafe");
    expectRetry(view.calls.slice(before + 1), "trend", cafeId);
  } finally {
    await act(async () => { stale.resolve(json(trend("72.00"))); });
  }
  await expectTrend(month.from, "46", "Juniper Cafe");
  await expectCategoryData();
  expect(view.category).toHaveBeenCalledTimes(1);
});

it.each(["category", "trend"] as const)("withholds paused cached %s data through the reconnect read", async panel => {
  const view = mount();
  await view.open();
  await expectCategoryData();
  await expectTrend(month.from, "24");
  const fresh = Promise.withResolvers<Response>();
  (panel === "category" ? view.category : view.selected).mockReturnValueOnce(fresh.promise);
  const count = view.calls.length;
  try {
    await act(async () => { onlineManager.setOnline(false); });
    await refresh(view, panel);
    expect(await screen.findByText(/waiting for a connection to load (?:the )?merchant/i)).toBeVisible();
    await waitFor(() => expectWithheld(panel));
    expect(view.calls).toHaveLength(count);
    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(view.calls.length).toBeGreaterThan(count));
    expectWithheld(panel);
    expectRetry(view.calls.slice(count), panel);
  } finally {
    await act(async () => { fresh.resolve(panel === "category" ? json(newCategories()) : json(trend("72.00"))); });
  }
  if (panel === "trend") {
    await expectTrend(month.from, "72");
    await expectCategoryData();
  } else {
    expect(await plot("category")).toHaveTextContent("Coffee & cake");
    await expectTrend(month.from, "24");
  }
});
