/** @vitest-environment jsdom */
// NEW-31 / R16.3: past weeks open inside the Weekly Recap dialog. Real wizard,
// provider, history view and query hooks on a real QueryClient; only transport,
// formatters, toasts and the chart are stubbed.
import { useState } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WeeklyRecapWizard from "../WeeklyRecapWizard";

const transport = vi.hoisted(() => ({ recap: vi.fn(), history: vi.fn(), feedback: vi.fn() }));
vi.mock("@/lib/protected-fetch", () => ({
  protectedFetch: (url: string, init: RequestInit) =>
    url === "/api/weekly-recap/history" ? transport.history(init) : transport.recap(init),
}));
vi.mock("@/lib/api", async original => ({ ...await original<typeof import("@/lib/api")>(), apiCall: transport.feedback }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ firstDayOfWeek: "Monday" }),
  useFormatters: () => ({ formatCurrency: (value: number | string, currency = "USD") => `${currency} ${value}` }),
}));
vi.mock("../components/WeeklyChart", () => ({ default: () => null }));

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
const refused = () => ({ ok: false, status: 403, statusText: "Forbidden",
  text: async () => JSON.stringify({ error: { message: "Recap access withdrawn", code: "FORBIDDEN" } }) });
const liveRecap = () => ok({
  weekStart: "2026-11-16", weekEnd: "2026-11-22", sections: { goals: true, recurring: true },
  netWorth: { current: 900, previous: 800, change: 100, changePercent: 12.5, series: [], trend: "up", currency: "ZMW" },
  spending: { total: 432.1, hasData: true, changePercent: 3, trend: [],
    topCategories: [{ categoryId: "cat-1", name: "Synthetic groceries", amount: 432.1, percent: 100 }] },
  recurring: null, upcomingBills: { upcoming: [], count: 0, totalMoney: null },
});
const pastWeeks = (spent = "61.25") => ok({ history: [{
  weekStart: "2026-11-09", weekEnd: "2026-11-15",
  summary: {
    netWorth: { status: "available", currency: "ZMW", current: 700, currentMoney: { amount: "700.00", currency: "ZMW" },
      previous: null, change: null, changePercent: null, trend: null, series: [] },
    spending: 61.25, spendingMoney: { amount: spent, currency: "ZMW" },
  },
}] });

let client: QueryClient;
function Dashboard() {
  const [open, setOpen] = useState(false);
  return <QueryClientProvider client={client}>
    <button onClick={() => setOpen(true)}>View Insights</button>
    {open && <WeeklyRecapWizard open onOpenChange={setOpen} />}
  </QueryClientProvider>;
}
async function openRecap() {
  const user = userEvent.setup();
  render(<Dashboard />);
  await user.click(screen.getByRole("button", { name: "View Insights" }));
  await screen.findByRole("button", { name: "Let's Dive In" });
  return user;
}
const historyButton = () => screen.getByRole("button", { name: "Recap history" });
const backButton = () => screen.getByRole("button", { name: "Back to this week" });
const weekButton = () => screen.findByRole("button", { name: "Nov 9 - Nov 15" });
const recheckAccess = () => act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });

beforeEach(() => {
  focusManager.setFocused(undefined);
  transport.recap.mockReset().mockImplementation(async () => liveRecap());
  transport.history.mockReset().mockImplementation(async () => pastWeeks());
  transport.feedback.mockReset().mockResolvedValue({ success: true });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => { cleanup(); client.clear(); focusManager.setFocused(undefined); });

it("reads past weeks only on request and returns to the same live step with its feedback", async () => {
  const user = await openRecap();
  await user.click(screen.getByRole("button", { name: "Let's Dive In" }));
  await screen.findByText("Net Worth Update");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("Synthetic groceries");
  await user.click(screen.getByRole("button", { name: "Positive feedback" }));
  expect(transport.history).not.toHaveBeenCalled();

  historyButton().focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByText("ZMW 61.25")).toBeInTheDocument();
  expect(transport.history).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  expect(backButton()).toHaveFocus();

  let release!: (value: ReturnType<typeof ok>) => void;
  transport.recap.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  await user.keyboard("{Enter}");
  expect(screen.queryByText("Weekly Recap History")).not.toBeInTheDocument();
  expect(screen.queryByText("Synthetic groceries")).not.toBeInTheDocument();
  await act(async () => { release(liveRecap()); });
  expect(await screen.findByText("Synthetic groceries")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Positive feedback" })).toHaveAttribute("aria-pressed", "true");
  expect(transport.feedback).toHaveBeenCalledTimes(1);

  recheckAccess();
  await waitFor(() => expect(transport.recap.mock.calls.length).toBeGreaterThan(2));
  expect(transport.history).toHaveBeenCalledTimes(1);
});

it("cancels an unfinished history read on leaving and shows only fresh figures on return", async () => {
  const user = await openRecap();
  await user.click(historyButton());
  await screen.findByText("ZMW 61.25");
  await user.click(backButton());

  let signal: AbortSignal | null | undefined;
  transport.history.mockImplementation((init: RequestInit) => { signal = init.signal; return new Promise(() => {}); });
  await user.click(historyButton());
  expect(screen.getByRole("status")).toHaveTextContent("Checking current access to recap history");
  expect(screen.queryByText("ZMW 61.25")).not.toBeInTheDocument();
  await user.click(backButton());
  expect(signal?.aborted).toBe(true);

  transport.history.mockImplementation(async () => pastWeeks("12.00"));
  await user.click(historyButton());
  expect(await screen.findByText("ZMW 12.00")).toBeInTheDocument();
  expect(screen.queryByText("ZMW 61.25")).not.toBeInTheDocument();
});

it("opens and closes a week by keyboard and keeps focus on it through an access check", async () => {
  const user = await openRecap();
  await user.click(historyButton());
  const week = await weekButton();
  week.focus();
  await user.keyboard("{Enter}");
  expect(week).toHaveAttribute("aria-expanded", "true");
  screen.getByRole("button", { name: "Close Details" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.queryByText("Week Details")).not.toBeInTheDocument();
  expect(week).toHaveFocus();

  await user.keyboard(" ");
  screen.getByRole("button", { name: "Close Details" }).focus();
  let release!: (value: ReturnType<typeof ok>) => void;
  transport.history.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  recheckAccess();
  await waitFor(() => expect(screen.queryByText("Week Details")).not.toBeInTheDocument());
  expect(screen.queryByText("ZMW 61.25")).not.toBeInTheDocument();
  expect(week).toHaveFocus();
  await act(async () => { release(pastWeeks("12.00")); });
  expect(await screen.findByText("Week Details")).toBeInTheDocument();
  expect(screen.getAllByText("ZMW 12.00")).toHaveLength(2);
});

it.each([
  ["refused", refused],
  ["unreadable", () => ok({ history: [{ weekStart: "2026-11-09" }] })],
])("removes the weeks when a later read is %s, and the live recap still opens", async (_label, reply) => {
  const user = await openRecap();
  await user.click(historyButton());
  await user.click(await weekButton());
  transport.history.mockImplementation(async () => reply());
  recheckAccess();
  expect(await screen.findByText("Unable to refresh recap history.")).toBeInTheDocument();
  expect(screen.queryByText("Week Details")).not.toBeInTheDocument();
  expect(screen.queryByText(/61\.25/)).not.toBeInTheDocument();
  expect(screen.queryByText(/No historical recaps/)).not.toBeInTheDocument();
  await user.click(backButton());
  expect(await screen.findByRole("button", { name: "Let's Dive In" })).toBeInTheDocument();
});

it("returns focus to the dashboard button when closed from the history", async () => {
  const user = await openRecap();
  await user.click(historyButton());
  await weekButton();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => expect(screen.getByRole("button", { name: "View Insights" })).toHaveFocus());
});
