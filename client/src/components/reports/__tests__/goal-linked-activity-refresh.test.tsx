/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsGoalsProgressResponse, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import type { GoalWire } from "@/features/goals/goalMoney";
import { useContributeFromAccount } from "@/features/goals/hooks/useContributeFromAccount";
import { reportKeys, useReportsGoalsProgress, useReportsSubcategoryBreakdown } from "@/hooks/use-reports";
import { useLinkTransaction, useTransferBetweenGoals, useUnlinkTransaction, useUnlinkTransactionFromGoal } from "@/hooks/useGoals";
import { clearCsrfToken } from "@/lib/csrf";
import { protectedFetch } from "@/lib/protected-fetch";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));

const date = "2026-04-15";
const now = `${date}T10:00:00Z`;
const timezone = "Africa/Lusaka";
const range = { from: "2026-01-01", to: "2026-12-31" };
const currency = "ZMW";
const money = (amount: number) => ({ amount: amount.toFixed(2), currency });
const goalId = "11111111-1111-4111-8111-111111111111";
const otherGoalId = "22222222-2222-4222-8222-222222222222";
const emergencyName = "Emergency savings";
const travelName = "Travel savings";
const transactionId = "33333333-3333-4333-8333-333333333333";
const recordId = "44444444-4444-4444-8444-444444444444";
const linkPath = `/api/goals/${goalId}/transactions`;
const unlinkPath = `${linkPath}/${transactionId}`;
const accountPath = `/api/goals/${goalId}/contributions/from-account`;
const transferPath = "/api/goals/transfers";
const progressPath = "/api/reports/goals/progress";
const savingsPath = "/api/reports/spending/subcategory";
const savingsParams = { ...range, type: "savingsContributions" } as const;
const progressKey = reportKeys.goalsProgress({ timezone });
const savingsKey = reportKeys.subcategoryBreakdown({ ...savingsParams, timezone });

const contributionLink = { transactionId, linkType: "contribution", amount: money(20) } as const;
const spendingLink = { transactionId, linkType: "spending", amount: money(20) } as const;
const funded = { accountId: recordId, idempotencyKey: transactionId, date, amount: money(20) };
const transfer = { fromGoalId: goalId, toGoalId: otherGoalId, amount: money(20) };

function goal(id: string, name: string, amount: number): GoalWire {
  return { id, name, householdId: "household", type: "save_up", currency, currentAmount: money(amount), targetAmount: money(100),
    progressAvailability: "available", spendingReducesProgress: true, status: "on_track", isArchived: false, isCompleted: false,
    startDate: range.from, createdAt: `${range.from}T10:00:00Z`, updatedAt: now, monthlyProjection: null, originalBalance: null,
    minimumPayment: null, monthlyPayment: null, oneTimePayment: null };
}

const emergency = (amount: number) => goal(goalId, emergencyName, amount);
const travel = (amount: number) => goal(otherGoalId, travelName, amount);
const success = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const unlinkReply = { message: "Transaction unlinked" };

function linkReply(link: typeof contributionLink | typeof spendingLink, balance: number) {
  return { goal: emergency(balance), link: { ...link, id: recordId, goalId, linkedAt: now,
    sourceAmount: money(20), sourceCurrency: currency, appliedDelta: money(link.linkType === "contribution" ? 20 : -20) } };
}

function reports(emergencyBalance: number, travelBalance: number, emergencyContributions = emergencyBalance, travelContributions = travelBalance) {
  const total = emergencyContributions + travelContributions;
  const goals = [
    { id: goalId, name: emergencyName, balance: emergencyBalance, contributions: emergencyContributions },
    { id: otherGoalId, name: travelName, balance: travelBalance, contributions: travelContributions },
  ];
  const progress: ReportsGoalsProgressResponse = {
    goals: goals.map(({ id, name, balance }) => ({ id, name, type: "save_up", targetAmount: money(100),
      currentAmount: money(balance), progress: balance, onTrack: true, progressAvailability: "available" })),
    summary: { totalGoals: 2, onTrackCount: 2, behindCount: 0, completedCount: 0 },
  };
  const savings: ReportsSubcategoryBreakdownResponse = {
    range: { ...range, currency }, type: "savingsContributions", groupedBy: "goal", total: money(total),
    items: goals.map(({ id, name, contributions }) => ({
      id, label: name, value: money(contributions), percent: Number((contributions / total * 100).toFixed(2)),
    })),
  };
  return { progress, savings };
}

const baseline = reports(32, 11);
const contributed = reports(52, 11);
const cases = [
  { action: "linkContribution", path: linkPath, method: "POST", input: contributionLink, receipt: linkReply(contributionLink, 52), before: baseline, after: contributed },
  { action: "linkSpending", path: linkPath, method: "POST", input: spendingLink, receipt: linkReply(spendingLink, 12), before: baseline, after: reports(12, 11, 32, 11) },
  { action: "unlink", path: unlinkPath, method: "DELETE", input: undefined, receipt: unlinkReply, before: contributed, after: baseline },
  { action: "unlinkFromGoal", path: unlinkPath, method: "DELETE", input: undefined, receipt: unlinkReply, before: contributed, after: baseline },
  { action: "accountContribution", path: accountPath, method: "POST", input: funded,
    receipt: { transactionId, replayed: false, goal: emergency(52) }, before: baseline, after: contributed },
  { action: "goalTransfer", path: transferPath, method: "POST", input: transfer, receipt: {
    transfer: { id: recordId, householdId: "household", ...transfer, createdAt: now }, fromGoal: emergency(12), toGoal: travel(31),
  }, before: baseline, after: reports(12, 31, 32, 11) },
] as const;

const fetchRequest = vi.mocked(protectedFetch);
let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    expect(input).toBe("/api/csrf-token");
    return Response.json({ csrfToken: "goal-write-token" });
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchRequest.mockReset();
  clearCsrfToken();
  vi.unstubAllGlobals();
  onlineManager.setOnline(wasOnline);
});

function mount() {
  type Read = { signal?: AbortSignal | null; reply: (response: Response) => void };
  const progress: Read[] = [];
  const savings: Read[] = [];
  const writes: Array<{ method: string | undefined; path: string; body: unknown; reply: Read["reply"] }> = [];
  fetchRequest.mockImplementation((input, init) => {
    const url = new URL(String(input), "https://example.test");
    const deferred = Promise.withResolvers<Response>();
    if (url.pathname === progressPath || url.pathname === savingsPath) {
      const isProgress = url.pathname === progressPath;
      expect(init?.method ?? "GET").toBe("GET");
      expect(Object.fromEntries(url.searchParams)).toEqual(isProgress ? { timezone } : { ...savingsParams, timezone });
      (isProgress ? progress : savings).push({ signal: init?.signal, reply: deferred.resolve });
    } else {
      expect(url.search).toBe("");
      writes.push({ path: url.pathname, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined,
        reply: deferred.resolve });
    }
    return deferred.promise;
  });

  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => {
    const progressReport = useReportsGoalsProgress();
    const savingsReport = useReportsSubcategoryBreakdown(savingsParams);
    const link = useLinkTransaction(goalId);
    const unlink = useUnlinkTransaction(goalId);
    const unlinkFromGoal = useUnlinkTransactionFromGoal();
    const accountContribution = useContributeFromAccount(goalId);
    const goalTransfer = useTransferBetweenGoals();
    return { progressReport, savingsReport, actions: {
      linkContribution: () => link.mutateAsync(contributionLink),
      linkSpending: () => link.mutateAsync(spendingLink),
      unlink: () => unlink.mutateAsync(transactionId),
      unlinkFromGoal: () => unlinkFromGoal.mutateAsync({ goalId, transactionId }),
      accountContribution: () => accountContribution.mutateAsync(funded),
      goalTransfer: () => goalTransfer.mutateAsync(transfer),
    } };
  }, { wrapper });

  async function reply(index: number, data: ReturnType<typeof reports>) {
    await act(async () => {
      progress[index].reply(success(data.progress));
      savings[index].reply(success(data.savings));
    });
  }

  function expectReads(count: number) {
    expect(progress).toHaveLength(count);
    expect(savings).toHaveLength(count);
    expect(fetchRequest).toHaveBeenCalledTimes(count * 2 + writes.length);
  }

  function expectData(data: ReturnType<typeof reports>) {
    expect(result.current.progressReport.data).toEqual(data.progress);
    expect(result.current.savingsReport.data).toEqual(data.savings);
    expect(client.getQueryData(progressKey)).toEqual(data.progress);
    expect(client.getQueryData(savingsKey)).toEqual(data.savings);
  }
  return { result, progress, savings, writes, reply, expectReads, expectData };
}

function observeOtherCache() {
  const debt = { range: { ...range, currency }, type: "debt", groupedBy: "liabilityAccount", total: money(0), items: [] };
  const transactionReports = [
    [reportKeys.subcategoryBreakdown({ ...range, timezone, type: "debt" }), debt],
    [reportKeys.subcategoryBreakdown({ ...range, timezone, type: "expense", groupId: "food" }), { ...debt, type: "expense", groupedBy: undefined }],
  ] as const;
  const exportsKey = reportKeys.exports({ status: "completed", limit: 10 });
  for (const [key, data] of transactionReports) client.setQueryData(key, data);
  client.setQueryData(exportsKey, { exports: [] });

  return (transactionChange: boolean) => {
    for (const [key, data] of transactionReports) {
      expect(client.getQueryData(key)).toEqual(data);
      expect(client.getQueryState(key)?.isInvalidated).toBe(transactionChange);
    }
    expect(client.getQueryState(exportsKey)?.isInvalidated).toBe(false);
  };
}

it.each(cases)("replaces each pending report exactly once after confirmed $action", async ({ action, path, method, input, receipt, before, after }) => {
  const assertOtherCache = observeOtherCache();
  const view = mount();
  await waitFor(() => view.expectReads(1));
  const { write } = await act(async () => ({ write: view.result.current.actions[action]() }));
  await waitFor(() => expect(view.writes).toHaveLength(1));
  expect(view.writes[0]).toMatchObject({ path, method, body: input });
  view.expectReads(1);
  await act(async () => {
    view.writes[0].reply(success(receipt, method === "DELETE" ? 200 : 201));
    const acknowledged = await write;
    if (method === "DELETE") expect(acknowledged).toEqual(unlinkReply);
  });
  await waitFor(() => view.expectReads(2));
  expect(view.progress[0].signal?.aborted).toBe(true);
  expect(view.savings[0].signal?.aborted).toBe(true);
  expect(view.progress[1].signal?.aborted).toBe(false);
  expect(view.savings[1].signal?.aborted).toBe(false);

  await view.reply(1, after);
  await waitFor(() => view.expectData(after));
  await view.reply(0, before);
  view.expectData(after);
  view.expectReads(2);
  assertOtherCache(action === "accountContribution");
});

it.each(cases)("keeps both pending reads when $action is refused", async ({ action, before }) => {
  const assertOtherCache = observeOtherCache();
  const view = mount();
  await waitFor(() => view.expectReads(1));
  const { refused } = await act(async () => ({ refused: view.result.current.actions[action]().catch((error: unknown) => error) }));
  await waitFor(() => expect(view.writes).toHaveLength(1));
  await act(async () => {
    view.writes[0].reply(Response.json({ success: false, error: { code: "FORBIDDEN", message: "Write refused" } }, { status: 403 }));
    expect(await refused).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });
  expect(view.progress[0].signal?.aborted).toBe(false);
  expect(view.savings[0].signal?.aborted).toBe(false);
  await view.reply(0, before);
  await waitFor(() => view.expectData(before));
  view.expectReads(1);
  assertOtherCache(false);
});
