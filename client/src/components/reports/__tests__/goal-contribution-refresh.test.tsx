/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsGoalsProgressResponse, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import type { GoalWire } from "@/features/goals/goalMoney";
import { useReverseContribution } from "@/features/goals/hooks/useGoalCorrections";
import { reportKeys } from "@/hooks/use-reports";
import { useAddContribution } from "@/hooks/useGoals";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { clearCsrfToken } from "@/lib/csrf";
import { refreshGoalContributionReports } from "@/lib/goal-contribution-report-refresh";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import { GoalsProgressWidget } from "../GoalsProgressWidget";
import { SubcategoryBreakdownWidget } from "../SubcategoryBreakdownWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));
vi.mock("wouter", async original => ({
  ...await original<typeof import("wouter")>(), useSearch: () => "year=2026",
}));

const timezone = "Africa/Lusaka";
const date = "2026-04-15";
const range = { from: "2026-01-01", to: "2026-12-31" };
const goalId = "11111111-1111-4111-8111-111111111111";
const originalId = "22222222-2222-4222-8222-222222222222";
const goalName = "Emergency savings";
const progressPath = "/api/reports/goals/progress";
const savingsPath = "/api/reports/spending/subcategory";
const addPath = `/api/goals/${goalId}/contribute`;
const reversePath = `/api/goals/${goalId}/contributions/${originalId}/reverse`;
const savingsParams = { ...range, timezone, type: "savingsContributions" } as const;
const progressKey = reportKeys.goalsProgress({ timezone });
const savingsKey = reportKeys.subcategoryBreakdown(savingsParams);
const fetchReport = vi.mocked(protectedFetch);
const money = (amount: number) => ({ amount: amount.toFixed(2), currency: "ZMW" });
const success = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const contribution = { id: goalId, data: { amount: money(20), date } };
const reversal = { contributionId: originalId, reason: "Entered twice" };

const savedText = (amount: number) => `${new Intl.NumberFormat("en-US", {
  style: "currency", currency: "ZMW", minimumFractionDigits: 0, maximumFractionDigits: 0,
}).format(amount).replace(/\s+/g, " ")} saved`;
const breakdownText = (amount: number) => new Intl.NumberFormat("en-ZM", {
  style: "currency", currency: "ZMW", maximumFractionDigits: 3,
}).format(amount).replace(/\s+/g, " ");

function savedGoal(amount: number): GoalWire {
  return {
    id: goalId, name: goalName, householdId: "household", type: "save_up", currency: "ZMW",
    targetAmount: money(100), currentAmount: money(amount), status: "on_track", progressAvailability: "available",
    isArchived: false, isCompleted: false, startDate: range.from, createdAt: `${range.from}T10:00:00Z`,
    updatedAt: `${date}T10:00:00Z`, monthlyProjection: null, originalBalance: null,
    minimumPayment: null, monthlyPayment: null, oneTimePayment: null,
  };
}

let client: QueryClient;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${date}T12:00:00Z`) });
  setHouseholdCalendarTimeZone(timezone);
  clearCsrfToken();
  vi.stubGlobal("fetch", vi.fn(async input => {
    expect(input).toBe("/api/csrf-token");
    return Response.json({ csrfToken: "goals-test-token" });
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
  clearCsrfToken();
  setHouseholdCalendarTimeZone(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount() {
  type Read = { signal?: AbortSignal | null; reply: (response: Response) => void };
  const progressReads: Read[] = [];
  const savingsReads: Read[] = [];
  const writes: Array<{ path: string; body: unknown; reply: Read["reply"] }> = [];
  fetchReport.mockImplementation((input, init) => {
    const url = new URL(String(input), "https://example.test");
    const deferred = Promise.withResolvers<Response>();
    if (url.pathname === progressPath || url.pathname === savingsPath) {
      const progress = url.pathname === progressPath;
      expect(init?.method ?? "GET").toBe("GET");
      expect(Object.fromEntries(url.searchParams)).toEqual(progress ? { timezone } : savingsParams);
      (progress ? progressReads : savingsReads).push({ signal: init?.signal, reply: deferred.resolve });
    } else if (url.pathname === addPath || url.pathname === reversePath) {
      expect(init?.method).toBe("POST");
      expect(url.search).toBe("");
      writes.push({ path: url.pathname, body: JSON.parse(String(init?.body)), reply: deferred.resolve });
    } else {
      throw new Error(`Unexpected goals request: ${url.pathname}`);
    }
    return deferred.promise;
  });

  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  const { result } = renderHook(() => ({ add: useAddContribution(), reverse: useReverseContribution(goalId) }), { wrapper: Wrapper });
  render(<Wrapper><GoalsProgressWidget /><SubcategoryBreakdownWidget metric="savingsContributions" /></Wrapper>);
  const goals = within(screen.getByRole("region", { name: "Goals Progress" }));
  const savings = within(screen.getByRole("region", { name: "Savings Contributions" }));

  async function replyToReads(index: number, amount: number) {
    const value = money(amount);
    const progress: ReportsGoalsProgressResponse = {
      goals: [{ id: goalId, name: goalName, type: "save_up", currentAmount: value, targetAmount: money(100),
        progress: amount, onTrack: true, progressAvailability: "available" }],
      summary: { totalGoals: 1, onTrackCount: 1, behindCount: 0, completedCount: 0 },
    };
    const breakdown: ReportsSubcategoryBreakdownResponse = {
      range: { ...range, currency: value.currency }, type: "savingsContributions", groupedBy: "goal", total: value,
      items: [{ id: goalId, label: goalName, value, percent: 100 }],
    };
    await act(async () => {
      progressReads[index].reply(success(progress));
      savingsReads[index].reply(success(breakdown));
    });
    return { progress, breakdown };
  }

  function expectReadCount(count: number) {
    expect(progressReads).toHaveLength(count);
    expect(savingsReads).toHaveLength(count);
    expect(fetchReport).toHaveBeenCalledTimes(count * 2 + writes.length);
  }

  async function expectVisible(amount: number) {
    expect(await goals.findByText(savedText(amount))).toBeVisible();
    const list = within(await savings.findByRole("list", { name: "Savings goals" }));
    expect(list.getByText(goalName)).toBeVisible();
    expect(list.getByText(breakdownText(amount))).toBeVisible();
    expect(savings.getByText("Total contributions").nextElementSibling).toHaveTextContent(breakdownText(amount));
  }

  return { result, writes, progressReads, savingsReads, goals, savings, replyToReads, expectReadCount, expectVisible };
}

it("refreshes both mounted reports after a contribution and a reversal, superseding both older reads", async () => {
  const view = mount();
  await waitFor(() => view.expectReadCount(1));
  const { added } = await act(async () => ({ added: view.result.current.add.mutateAsync(contribution) }));
  await waitFor(() => expect(view.writes).toHaveLength(1));
  expect(view.writes[0]).toMatchObject({ path: addPath, body: contribution.data });
  view.expectReadCount(1);
  await act(async () => {
    view.writes[0].reply(success({ goal: savedGoal(50), contribution: {
      id: "33333333-3333-4333-8333-333333333333", goalId, amount: "20.00", date, createdAt: `${date}T10:00:00Z`,
    } }, 201));
    await added;
  });
  await waitFor(() => view.expectReadCount(2));
  expect(view.progressReads[0].signal?.aborted).toBe(true);
  expect(view.savingsReads[0].signal?.aborted).toBe(true);

  // Correct the original K12 within the initial K30, leaving the newly added K20 intact.
  const { reversed } = await act(async () => ({ reversed: view.result.current.reverse.mutateAsync(reversal) }));
  await waitFor(() => expect(view.writes).toHaveLength(2));
  expect(view.writes[1]).toMatchObject({ path: reversePath, body: { reason: reversal.reason } });
  view.expectReadCount(2);
  await act(async () => {
    view.writes[1].reply(success({ goal: savedGoal(38), correction: {
      id: "44444444-4444-4444-8444-444444444444", goalId, date, kind: "correction",
      correctsContributionId: originalId, amount: money(-12), appliedDelta: money(-12),
    } }, 201));
    await reversed;
  });
  await waitFor(() => view.expectReadCount(3));
  expect(view.progressReads[1].signal?.aborted).toBe(true);
  expect(view.savingsReads[1].signal?.aborted).toBe(true);
  expect(view.goals.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(view.savings.queryByText("Total contributions")).not.toBeInTheDocument();

  const latest = await view.replyToReads(2, 38);
  await view.expectVisible(38);
  await view.replyToReads(1, 50);
  await view.replyToReads(0, 30);
  await view.expectVisible(38);
  expect(client.getQueryData(progressKey)).toEqual(latest.progress);
  expect(client.getQueryData(savingsKey)).toEqual(latest.breakdown);
  view.expectReadCount(3);
});

it("leaves both confirmed reports in place when validation refuses a reversal", async () => {
  const view = mount();
  await waitFor(() => view.expectReadCount(1));
  const prior = await view.replyToReads(0, 30);
  await view.expectVisible(30);

  const invalid = { ...reversal, reason: "x".repeat(501) };
  const { refused } = await act(async () => ({ refused: view.result.current.reverse.mutateAsync(invalid).catch(error => error) }));
  await waitFor(() => expect(view.writes).toHaveLength(1));
  expect(view.writes[0]).toMatchObject({ path: reversePath, body: { reason: invalid.reason } });
  await act(async () => {
    view.writes[0].reply(Response.json({ success: false, error: { code: "VALIDATION_ERROR", message: "Invalid correction data" } }, { status: 400 }));
    expect(await refused).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
  });
  await view.expectVisible(30);
  expect(client.getQueryData(progressKey)).toEqual(prior.progress);
  expect(client.getQueryData(savingsKey)).toEqual(prior.breakdown);
  expect(client.getQueryState(progressKey)?.isInvalidated).toBe(false);
  expect(client.getQueryState(savingsKey)?.isInvalidated).toBe(false);
  view.expectReadCount(1);
});

it("refreshes progress without restarting the savings breakdown after an investment contribution", async () => {
  const view = mount();
  await waitFor(() => view.expectReadCount(1));
  const { added } = await act(async () => ({ added: view.result.current.add.mutateAsync(contribution) }));
  await waitFor(() => expect(view.writes).toHaveLength(1));
  const name = "Retirement contributions";
  await act(async () => {
    view.writes[0].reply(success({
      goal: { ...savedGoal(50), name, type: "investment", progressSource: "contributions" },
      contribution: { id: "33333333-3333-4333-8333-333333333333", goalId, amount: "20.00", date, createdAt: `${date}T10:00:00Z` },
    }, 201));
    expect((await added).goal.type).toBe("investment");
  });
  await waitFor(() => expect(view.progressReads).toHaveLength(2));
  expect(view.progressReads[0].signal?.aborted).toBe(true);
  expect(view.savingsReads).toHaveLength(1);
  expect(view.savingsReads[0].signal?.aborted).toBe(false);
  expect(client.getQueryState(savingsKey)).toMatchObject({ fetchStatus: "fetching", isInvalidated: false });

  const progress: ReportsGoalsProgressResponse = {
    goals: [{ id: goalId, name, type: "investment", currentAmount: money(50), targetAmount: money(100),
      progress: 50, onTrack: true, progressAvailability: "available" }],
    summary: { totalGoals: 1, onTrackCount: 1, behindCount: 0, completedCount: 0 },
  };
  const savings: ReportsSubcategoryBreakdownResponse = {
    range: { ...range, currency: "ZMW" }, type: "savingsContributions", groupedBy: "goal", total: money(0), items: [],
  };
  await act(async () => {
    view.progressReads[1].reply(success(progress));
    view.savingsReads[0].reply(success(savings));
  });
  expect(await view.goals.findByText(name)).toBeVisible();
  expect(view.goals.getByText(savedText(50))).toBeVisible();
  expect(await view.savings.findByText("No savings contributions for this period.")).toBeVisible();
  expect(client.getQueryData(savingsKey)).toEqual(savings);
  expect(fetchReport).toHaveBeenCalledTimes(4);
});

it.each(["current", "retired"] as const)("scopes the savings report refresh from a %s operation", async state => {
  const operation = createOperationLifetime({ subject: "member", household: "household" });
  activateOperationLifetime(operation);
  const keys = [
    progressKey,
    savingsKey,
    reportKeys.debt({ ...range, timezone }),
    reportKeys.subcategoryBreakdown({ ...range, timezone, type: "debt" }),
    reportKeys.subcategoryBreakdown({ ...range, timezone, type: "expense", groupId: "food" }),
    reportKeys.exports({ status: "completed", limit: 10 }),
    reportKeys.export("55555555-5555-4555-8555-555555555555"),
  ];
  const reads = keys.map(queryKey => {
    const response = Promise.withResolvers<null>();
    const aborted = vi.fn();
    const settled = client.fetchQuery({
      queryKey, networkMode: "always", queryFn: ({ signal }) => {
        signal.addEventListener("abort", aborted, { once: true });
        return response.promise;
      },
    }).catch(() => undefined);
    return { queryKey, aborted, response, settled };
  });

  try {
    if (state === "retired") retireOperationLifetime(operation);
    refreshGoalContributionReports(client, operation, true);
    for (const { queryKey, aborted } of reads) {
      const refreshed = state === "current" && (queryKey === progressKey || queryKey === savingsKey);
      expect(aborted).toHaveBeenCalledTimes(refreshed ? 1 : 0);
      expect(client.getQueryState(queryKey)).toMatchObject({
        fetchStatus: refreshed ? "idle" : "fetching", isInvalidated: refreshed,
      });
    }
  } finally {
    for (const { response } of reads) response.resolve(null);
    await Promise.all(reads.map(({ settled }) => settled));
    if (operation.active) retireOperationLifetime(operation);
  }
});
