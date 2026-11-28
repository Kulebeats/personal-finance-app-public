/** @vitest-environment jsdom */
// C3-30 follow-up: the Goals step stays mounted through the recap's periodic
// access check, so its mount-time fetch of /goals/summary no longer runs. After
// each confirmed check the step must show a goals summary fetched after that
// confirmation, never the cached one from before it. Real wizard, real
// provider, real useWeeklyRecapData and real useGoalsSummary (its 30 s
// staleTime included) on a real QueryClient; only transport, formatters and
// the chart are stubbed.
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WeeklyRecapData } from "@shared/weekly-recap";
import WeeklyRecapWizard from "../WeeklyRecapWizard";

const transport = vi.hoisted(() => ({ recap: vi.fn(), goals: vi.fn(), feedback: vi.fn() }));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: transport.recap }));
vi.mock("@/lib/api", async original => ({
  ...await original<typeof import("@/lib/api")>(),
  apiCall: (path: string) => (path === "/goals/summary" ? transport.goals() : transport.feedback()),
}));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ firstDayOfWeek: "Monday" }),
  useFormatters: () => ({ formatCurrency: (value: number) => `ZMW ${value.toFixed(2)}` }),
}));
vi.mock("../components/WeeklyChart", () => ({ default: () => null }));

const RECAP = {
  weekStart: "2026-11-16", weekEnd: "2026-11-22", sections: { goals: true, recurring: true },
  netWorth: { current: 900, previous: 800, change: 100, changePercent: 12.5, series: [], trend: "up", currency: "ZMW" },
  spending: { total: 432.1, hasData: true, changePercent: 3, trend: [],
    topCategories: [{ categoryId: "cat-1", name: "Synthetic groceries", amount: 432.1, percent: 100 }] },
  recurring: { upcoming: [], count: 0, totalAmount: 0 },
} as unknown as WeeklyRecapData;
const ok = () => ({ ok: true, status: 200, json: async () => ({ success: true, data: RECAP }) });
const summary = (total: number, totalSaved: string) => ({ success: true, data: {
  saveUp: { total, onTrack: total, totalSaved, totalTarget: "500.00" }, payDown: { total: 0, onTrack: 0 },
} });

let client: QueryClient;
const STEPS = ["Net Worth Update", "Weekly Spending", "Upcoming Bills", "Goals Progress"];
const savedFigure = () => within(screen.getByText("Total Saved").closest("div.border") as HTMLElement);

beforeEach(() => {
  focusManager.setFocused(undefined);
  transport.recap.mockReset().mockResolvedValue(ok());
  transport.goals.mockReset().mockResolvedValueOnce(summary(1, "40.00"));
  transport.feedback.mockReset().mockResolvedValue({ success: true });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => { cleanup(); client.clear(); focusManager.setFocused(undefined); });

it("fetches the goals summary again after each confirmed access check, and never shows the earlier one", async () => {
  const user = userEvent.setup();
  render(<QueryClientProvider client={client}><WeeklyRecapWizard open onOpenChange={vi.fn()} /></QueryClientProvider>);
  await user.click(await screen.findByRole("button", { name: "Let's Dive In" }));
  for (const heading of STEPS) {
    await screen.findByText(heading);
    if (heading !== "Goals Progress") await user.click(screen.getByRole("button", { name: "Continue" }));
  }
  await waitFor(() => expect(savedFigure().getByText("ZMW 40.00")).toBeInTheDocument());

  // Goals changed meanwhile (well inside the summary's 30 s staleTime).
  let releaseGoals!: () => void;
  transport.goals.mockImplementation(() => new Promise(resolve => {
    releaseGoals = () => resolve(summary(2, "95.00"));
  }));
  const goalCalls = transport.goals.mock.calls.length;
  // A same-member window-focus re-check of the recap.
  act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
  await waitFor(() => expect(transport.recap.mock.calls.length).toBeGreaterThan(1));
  await waitFor(() => expect(screen.queryByText(/Checking current access/i)).not.toBeInTheDocument());

  // Confirmed again: the summary is fetched again, and the cached figure is not shown while it loads.
  await waitFor(() => expect(transport.goals.mock.calls.length).toBeGreaterThan(goalCalls));
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
  await act(async () => { releaseGoals(); });
  await waitFor(() => expect(savedFigure().getByText("ZMW 95.00")).toBeInTheDocument());
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
});
