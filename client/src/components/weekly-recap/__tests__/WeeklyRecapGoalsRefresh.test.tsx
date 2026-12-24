/** @vitest-environment jsdom */
// C3-30 follow-up: the Goals step stays mounted through the recap's periodic
// access check, so its mount-time fetch of /goals/summary no longer runs. After
// each confirmed check the step must show a goals summary fetched after that
// confirmation, never the cached one from before it. Real wizard, real
// provider, real useWeeklyRecapData and real useGoalsSummary (its 30 s
// staleTime included) on a real QueryClient; only transport, formatters and
// the chart are stubbed.
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WeeklyRecapData } from "@shared/weekly-recap";
import WeeklyRecapWizard from "../WeeklyRecapWizard";
import { useConfirmedGoalsSummary } from "../hooks/useConfirmedGoalsSummary";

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
  upcomingBills: { upcoming: [], count: 0, totalMoney: null },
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

it("never shows a goals total requested before the latest confirmation, even when it arrives after it", async () => {
  // Every goals request is held until released, in the order it was made.
  const held: Array<(value: ReturnType<typeof summary>) => void> = [];
  transport.goals.mockReset().mockImplementation(() => new Promise(resolve => { held.push(resolve); }));
  const user = userEvent.setup();
  render(<QueryClientProvider client={client}><WeeklyRecapWizard open onOpenChange={vi.fn()} /></QueryClientProvider>);
  await user.click(await screen.findByRole("button", { name: "Let's Dive In" }));
  for (const heading of STEPS) {
    await screen.findByText(heading);
    if (heading !== "Goals Progress") await user.click(screen.getByRole("button", { name: "Continue" }));
  }
  await waitFor(() => expect(held).toHaveLength(1));
  await screen.findByText("Loading goals...");

  // While the first request is in flight, a goal is made private and the recap re-checks access.
  const recapCalls = transport.recap.mock.calls.length;
  act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
  await waitFor(() => expect(transport.recap.mock.calls.length).toBeGreaterThan(recapCalls));
  await waitFor(() => expect(screen.queryByText(/Checking current access/i)).not.toBeInTheDocument());

  // The answer to the request made before the confirmation arrives late: it is not shown as current.
  await act(async () => { held[0](summary(1, "40.00")); });
  await waitFor(() => expect(held).toHaveLength(2));
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
  expect(screen.getByText("Loading goals...")).toBeInTheDocument();

  // Only the request made after the confirmation supplies the figure.
  await act(async () => { held[1](summary(1, "95.00")); });
  await waitFor(() => expect(savedFigure().getByText("ZMW 95.00")).toBeInTheDocument());
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
});

/** Opens the recap at its Goals step, which shows the first goals summary (ZMW 40.00). */
async function openGoalsStep() {
  const user = userEvent.setup();
  render(<QueryClientProvider client={client}><WeeklyRecapWizard open onOpenChange={vi.fn()} /></QueryClientProvider>);
  await user.click(await screen.findByRole("button", { name: "Let's Dive In" }));
  for (const heading of STEPS) {
    await screen.findByText(heading);
    if (heading !== "Goals Progress") await user.click(screen.getByRole("button", { name: "Continue" }));
  }
  await waitFor(() => expect(savedFigure().getByText("ZMW 40.00")).toBeInTheDocument());
}
/**
 * A refetch of the mounted goals summary that does not re-check the recap, e.g. after a goal write.
 * React Query notifies observers on a later macrotask, so the step's render after the settled refetch
 * is flushed before anything is asserted about it.
 */
const refetchGoals = async () => {
  await act(async () => { await client.refetchQueries({ queryKey: ["goals", "summary"] }); });
  await act(() => new Promise<void>(resolve => { setTimeout(resolve, 0); }));
};
/** The one mounted goals-summary query's settled error. */
const goalsError = () => {
  const queries = client.getQueryCache().findAll({ queryKey: ["goals", "summary"] });
  expect(queries).toHaveLength(1);
  return queries[0].state.error;
};
const HIDDEN = "Figures are hidden until your current access is confirmed.";
const forbidden = () => Object.assign(new Error("Forbidden"), { status: 403, code: "FORBIDDEN" });

it("withdraws the goal figures when a refetch is refused (403) while the session is re-checked", async () => {
  await openGoalsStep();
  // The server no longer lets this member see the household's goals; the session refresh it triggers is still pending.
  transport.goals.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403, code: "FORBIDDEN" }));

  await refetchGoals();

  await waitFor(() => expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument());
  expect(screen.getByText("Figures are hidden until your current access is confirmed.")).toBeInTheDocument();
});

it("keeps this confirmation's goal figures when a refetch fails on the network", async () => {
  await openGoalsStep();
  const networkFailure = new TypeError("Failed to fetch");
  transport.goals.mockRejectedValueOnce(networkFailure);
  const goalCalls = transport.goals.mock.calls.length;

  await refetchGoals();

  // The refetch reached the goals transport and the query settled with this failure.
  expect(transport.goals.mock.calls.length).toBe(goalCalls + 1);
  expect(goalsError()).toBe(networkFailure);
  expect(savedFigure().getByText("ZMW 40.00")).toBeInTheDocument();
  expect(screen.queryByText(HIDDEN)).not.toBeInTheDocument();
});

it("keeps the figures withdrawn after a refusal when the next refetch fails on the network (D1)", async () => {
  await openGoalsStep();
  transport.goals.mockRejectedValueOnce(forbidden());
  await refetchGoals();
  await waitFor(() => expect(screen.getByText(HIDDEN)).toBeInTheDocument());

  // A network failure replaces the 403 as the query's error; no goals request has succeeded since the refusal.
  const networkFailure = new TypeError("Failed to fetch");
  transport.goals.mockRejectedValueOnce(networkFailure);
  await refetchGoals();

  expect(goalsError()).toBe(networkFailure);
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
  expect(screen.getByText(HIDDEN)).toBeInTheDocument();
});

it("shows the figures again once a goals request succeeds after the refusal", async () => {
  await openGoalsStep();
  transport.goals.mockRejectedValueOnce(forbidden());
  await refetchGoals();
  await waitFor(() => expect(screen.getByText(HIDDEN)).toBeInTheDocument());

  transport.goals.mockResolvedValueOnce(summary(1, "95.00"));
  await refetchGoals();

  await waitFor(() => expect(savedFigure().getByText("ZMW 95.00")).toBeInTheDocument());
  expect(screen.queryByText(HIDDEN)).not.toBeInTheDocument();
});

it("withdraws the figures when a refusal is followed by a network failure before the step renders it (E2)", async () => {
  await openGoalsStep();
  transport.goals.mockRejectedValueOnce(forbidden()).mockRejectedValueOnce(new TypeError("Failed to fetch"));

  // Both refetches settle before React Query notifies the step, so the step never renders the 403.
  await act(async () => {
    await client.refetchQueries({ queryKey: ["goals", "summary"] });
    await client.refetchQueries({ queryKey: ["goals", "summary"] });
  });
  await act(() => new Promise<void>(resolve => { setTimeout(resolve, 0); }));

  expect(goalsError()).toBeInstanceOf(TypeError);
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
  expect(screen.getByText(HIDDEN)).toBeInTheDocument();
});

it("keeps a confirmation refused when its goals summary is remounted before any request succeeds (E2)", async () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const first = renderHook(() => useConfirmedGoalsSummary(false, 1), { wrapper });
  await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
  transport.goals.mockRejectedValueOnce(forbidden());
  await refetchGoals();
  await waitFor(() => expect(first.result.current.isRefused).toBe(true));
  transport.goals.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await refetchGoals();

  // Remounted under the same confirmation while the query still holds the summary; its next request is pending.
  transport.goals.mockImplementation(() => new Promise(() => {}));
  first.unmount();
  const second = renderHook(() => useConfirmedGoalsSummary(false, 1), { wrapper });

  expect(second.result.current.data?.saveUp.totalSaved).toBe("40.00");
  expect(second.result.current.isRefused).toBe(true);
});

it("keeps the figures withdrawn when the refused key's cache is written without a goals request (E2)", async () => {
  await openGoalsStep();
  transport.goals.mockRejectedValueOnce(forbidden());
  await refetchGoals();
  await waitFor(() => expect(screen.getByText(HIDDEN)).toBeInTheDocument());

  // A cache write gives the key a later dataUpdatedAt and clears its error; no request has succeeded.
  const [query] = client.getQueryCache().findAll({ queryKey: ["goals", "summary"] });
  act(() => { client.setQueryData(query.queryKey, summary(1, "40.00").data); });
  await act(() => new Promise<void>(resolve => { setTimeout(resolve, 0); }));

  expect(goalsError()).toBeNull();
  expect(screen.queryByText("ZMW 40.00")).not.toBeInTheDocument();
  expect(screen.getByText(HIDDEN)).toBeInTheDocument();
});

/** Settles one held goals request. */
interface Held { readonly resolve: (value: ReturnType<typeof summary>) => void; readonly reject: (error: unknown) => void }
/**
 * Mounts the hook for one confirmation with ZMW 40.00 cached, then starts refetch A and refetch B on the
 * same key, so B supersedes A. Both are held until the test settles them.
 */
async function supersededRefetch() {
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useConfirmedGoalsSummary(false, 1), { wrapper });
  await waitFor(() => expect(hook.result.current.data?.saveUp.totalSaved).toBe("40.00"));
  const held: Held[] = [];
  transport.goals.mockImplementation(() => new Promise((resolve, reject) => { held.push({ resolve, reject }); }));
  act(() => { void client.refetchQueries({ queryKey: ["goals", "summary"] }); });
  act(() => { void client.refetchQueries({ queryKey: ["goals", "summary"] }); });
  await waitFor(() => expect(held).toHaveLength(2));
  const settle = async (step: () => void) => {
    await act(async () => { step(); });
    await act(() => new Promise<void>(resolve => { setTimeout(resolve, 0); }));
  };
  return { hook, a: held[0], b: held[1], settle };
}

it("keeps the figures withdrawn when a superseded refetch succeeds after the newer one is refused (E3)", async () => {
  const { hook, a, b, settle } = await supersededRefetch();
  await settle(() => b.reject(forbidden()));
  expect(hook.result.current.isRefused).toBe(true);

  // A started before B; its late success is discarded by React Query and proves nothing about access now.
  await settle(() => a.resolve(summary(1, "40.00")));
  hook.rerender();

  expect((hook.result.current.error as { status?: number } | null)?.status).toBe(403);
  expect(hook.result.current.isRefused).toBe(true);
});

it("shows the figures when a superseded refetch is refused after the newer one succeeds (E3)", async () => {
  const { hook, a, b, settle } = await supersededRefetch();
  await settle(() => b.resolve(summary(1, "95.00")));
  expect(hook.result.current.data?.saveUp.totalSaved).toBe("95.00");

  // A's late 403 answers a request React Query has already superseded.
  await settle(() => a.reject(forbidden()));
  hook.rerender();

  expect(hook.result.current.data?.saveUp.totalSaved).toBe("95.00");
  expect(hook.result.current.isRefused).toBe(false);
});
