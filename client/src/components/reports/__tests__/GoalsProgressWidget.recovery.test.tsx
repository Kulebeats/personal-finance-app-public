/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsGoalsProgressResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { protectedFetch } from "@/lib/protected-fetch";
import { GoalsProgressWidget } from "../GoalsProgressWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));

const timezone = "Africa/Lusaka";
const key = reportKeys.goalsProgress({ timezone });
const fetchReport = vi.mocked(protectedFetch);
const waiting = "Waiting for a connection to load goals.";
const empty = "No goals set";
const error = "Unable to load goals progress";
const rawRefusal = "Internal goal read restriction";
const money = (amount: string, currency = "USD") => ({ amount, currency });
const statusIcons = ".lucide-clock, .lucide-circle-check, .lucide-circle-check-big, .lucide-check-circle-2, "
  + ".lucide-triangle-alert, .lucide-alert-triangle";

const prior: ReportsGoalsProgressResponse = {
  goals: [
    { id: "shared", name: "Earlier shared savings", type: "save_up", targetAmount: money("950.00"),
      currentAmount: money("310.96"), progress: 33, monthlyRequired: money("27.43"), onTrack: true,
      progressAvailability: "available" },
    { id: "debt", name: "Earlier debt plan", type: "pay_down", targetAmount: money("940.73", "EUR"),
      currentAmount: money("378.54", "EUR"), progress: 40, onTrack: false, progressAvailability: "available" },
    { id: "finished", name: "Earlier finished goal", type: "save_up", targetAmount: money("610.00", "GBP"),
      currentAmount: money("610.00", "GBP"), progress: 100, onTrack: true, progressAvailability: "available" },
  ],
  summary: { totalGoals: 3, onTrackCount: 2, behindCount: 1, completedCount: 1 },
};
const recovered: ReportsGoalsProgressResponse = {
  goals: [
    { id: "shared", name: "Current shared savings", type: "save_up", targetAmount: money("864.50"),
      currentAmount: null, progress: null, onTrack: null, monthlyRequired: null, progressAvailability: "unavailable" },
    { id: "debt", name: "Current private debt", type: "pay_down", targetAmount: null,
      currentAmount: null, progress: null, onTrack: null, monthlyRequired: null, progressAvailability: "unavailable" },
  ],
  summary: { totalGoals: 2, onTrackCount: 0, behindCount: 0, completedCount: 0 },
};
const zeroGoals: ReportsGoalsProgressResponse = {
  goals: [], summary: { totalGoals: 0, onTrackCount: 0, behindCount: 0, completedCount: 0 },
};
const success = (data: ReportsGoalsProgressResponse) => Response.json({ success: true, data });
const refusal = () => Response.json({ success: false, error: { code: "FORBIDDEN", message: rawRefusal } }, { status: 403 });

let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchReport.mockImplementation(async input => { throw new Error(`Unexpected goals progress read: ${input}`); });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
  onlineManager.setOnline(wasOnline);
});

function mount() {
  const mounted = render(<QueryClientProvider client={client}><GoalsProgressWidget /></QueryClientProvider>);
  return { ...mounted, widget: screen.getByRole("region", { name: "Goals Progress" }) };
}

function expectReads(count: number) {
  expect(fetchReport).toHaveBeenCalledTimes(count);
  for (const [input, init] of fetchReport.mock.calls) {
    const url = new URL(String(input), "https://example.test");
    expect(url.pathname).toBe("/api/reports/goals/progress");
    expect(Object.fromEntries(url.searchParams)).toEqual({ timezone });
    expect(init?.method ?? "GET").toBe("GET");
  }
}

function expectPriorWithheld(widget: HTMLElement) {
  expect(widget).not.toHaveTextContent(/Earlier shared savings|Earlier debt plan|Earlier finished goal/);
  expect(widget).not.toHaveTextContent(/310\.96|\$950|27\.43|378\.54|940\.73|£610|33%|40%|100%|2 on track/);
}

function expectRechecking(widget: HTMLElement) {
  expectPriorWithheld(widget);
  expect(widget).not.toHaveTextContent(/\bon track\b|No goals set/);
  expect(within(widget).queryByRole("progressbar")).not.toBeInTheDocument();
  expect(widget.querySelector(statusIcons)).toBeNull();
}

async function expectConfirmed(widget: HTMLElement) {
  const view = within(widget);
  expect(await view.findByText("Earlier shared savings")).toBeVisible();
  expect(view.getByText("$310.96 saved")).toBeVisible();
  expect(view.getByText("€378.54 remaining")).toBeVisible();
  expect(view.getByText("2 on track")).toBeVisible();
  expect(view.getAllByRole("progressbar")).toHaveLength(3);
  expect(widget.querySelectorAll(statusIcons)).toHaveLength(3);
}

async function expectRecovered(widget: HTMLElement) {
  const view = within(widget);
  expect(await view.findByText("Current shared savings")).toBeVisible();
  expect(view.getByText("Current private debt")).toBeVisible();
  expect(view.getAllByText(/^Target:/).map(item => item.textContent)).toEqual(["Target: $864.50"]);
  expect(view.getAllByText("Progress unavailable")).toHaveLength(2);
  expect(view.getByText("0 on track")).toBeVisible();
  expect(view.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(view.queryByText(/remaining|saved|needed|%/)).not.toBeInTheDocument();
  expect(view.queryByRole("alert")).not.toBeInTheDocument();
  expect(widget.querySelector(statusIcons)).toBeNull();
  expectPriorWithheld(widget);
}

it("waits offline on the first read and shows empty only after a successful empty reply", async () => {
  onlineManager.setOnline(false);
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(pending.promise);
  const { widget } = mount();
  const view = within(widget);

  expect(await view.findByRole("status")).toHaveTextContent(waiting);
  expectRechecking(widget);
  expectReads(0);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectReads(1));
  expectRechecking(widget);
  await act(async () => pending.resolve(success(zeroGoals)));
  expect(await view.findByText(empty)).toBeVisible();
  expect(view.queryByText(waiting)).not.toBeInTheDocument();
  expect(view.queryByRole("alert")).not.toBeInTheDocument();
  expectReads(1);
});

it("rechecks a recently cached remount before showing any goal, status icon or summary count", async () => {
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(prior)).mockReturnValueOnce(pending.promise);
  const first = mount();
  await expectConfirmed(first.widget);
  first.unmount();
  expect(client.getQueryData(key)).toEqual(prior);

  const { widget } = mount();
  expectRechecking(widget);
  await waitFor(() => expectReads(2));
  expectRechecking(widget);
  await act(async () => pending.resolve(success(recovered)));
  await expectRecovered(widget);
  expectReads(2);
});

it("withdraws warm goals through offline invalidation and refusal, then recovers on Try again", async () => {
  const denied = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(prior)).mockReturnValueOnce(denied.promise).mockReturnValueOnce(retry.promise);
  const { widget } = mount();
  const view = within(widget);
  await expectConfirmed(widget);

  act(() => {
    onlineManager.setOnline(false);
    void client.invalidateQueries({ queryKey: key, exact: true });
  });
  expect(await view.findByRole("status")).toHaveTextContent(waiting);
  expectRechecking(widget);
  expectReads(1);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectReads(2));
  expectRechecking(widget);
  await act(async () => denied.resolve(refusal()));

  const alert = await view.findByRole("alert");
  expect(within(alert).getByRole("heading", { name: error })).toBeVisible();
  expect(widget).not.toHaveTextContent(rawRefusal);
  expect(client.getQueryData(key)).toEqual(prior);
  expectRechecking(widget);

  await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expectReads(3));
  expectRechecking(widget);
  await act(async () => retry.resolve(success(recovered)));
  await expectRecovered(widget);
  expect(client.getQueryData(key)).toEqual(recovered);
  expectReads(3);
});

it("withdraws cached goals when invalidated without refetch and pauses an offline retry", async () => {
  const retry = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(prior)).mockReturnValueOnce(retry.promise);
  const { widget } = mount();
  const view = within(widget);
  await expectConfirmed(widget);

  await act(async () => { await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" }); });
  const alert = await view.findByRole("alert");
  expect(within(alert).getByRole("heading", { name: error })).toBeVisible();
  expect(client.getQueryData(key)).toEqual(prior);
  expectRechecking(widget);
  expectReads(1);

  act(() => onlineManager.setOnline(false));
  await userEvent.setup().click(view.getByRole("button", { name: "Try again" }));
  expect(await view.findByRole("status")).toHaveTextContent(waiting);
  expectRechecking(widget);
  expectReads(1);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectReads(2));
  expectRechecking(widget);
  await act(async () => retry.resolve(success(recovered)));
  await expectRecovered(widget);
  expectReads(2);
});

it("replaces a pending first read on reconnect and discards its later success", async () => {
  const earlier = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise);
  const { widget } = mount();
  await waitFor(() => expectReads(1));
  const firstSignal = fetchReport.mock.calls[0][1]?.signal;

  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  await waitFor(() => expectReads(2));
  expect(firstSignal?.aborted).toBe(true);
  expectRechecking(widget);
  await act(async () => current.resolve(success(recovered)));
  await expectRecovered(widget);

  await act(async () => earlier.resolve(success(prior)));
  await expectRecovered(widget);
  expect(client.getQueryData(key)).toEqual(recovered);
  expectReads(2);
});
