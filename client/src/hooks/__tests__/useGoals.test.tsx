/**
 * @vitest-environment jsdom
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/csrf";
import { buildInvestmentDraft, buildPayDownDraft, buildSaveUpDraft } from "@/features/goals/components/GoalEditModalData";
import {
  goalKeys,
  useAddContribution,
  useAssignAccountForGoal,
  useCreateGoal,
  useDeleteGoal,
  useGoal,
  useGoalActivity,
  useGoalAssignmentsAll,
  useGoalContributions,
  useGoalProjection,
  useGoalTransactions,
  useGoals,
  useGoalsSummary,
  useGoalTransfersForGoal,
  useLinkTransaction,
  useTransactionGoalLinks,
  useTransferBetweenGoals,
  useUnlinkTransactionFromGoal,
  useUpdateGoal,
  useAvailableFunds,
} from "../useGoals";

const toastSpy = vi.fn();
const endpointFetch = vi.fn();

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy }),
}));

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return { queryClient, wrapper };
};

const mockFetchResponse = (data: unknown, ok = true): Response =>
  new Response(JSON.stringify(data), { status: ok ? 200 : 400 });

describe("useGoals hooks", () => {
  const goalId = "11111111-1111-1111-1111-111111111111";
  const usd = (amount: string) => ({ amount, currency: "USD" });

  beforeEach(() => {
    toastSpy.mockReset();
    clearCsrfToken(); endpointFetch.mockReset();
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/csrf-token"
      ? Promise.resolve(new Response(JSON.stringify({ csrfToken: "goals-test-token" })))
      : endpointFetch(input, init));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("fetches goals with query params", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: goalId,
            name: "Emergency Fund",
            type: "save_up",
            goalType: "emergency_fund",
            targetAmount: "500.00",
            currentAmount: "100.00",
            currency: "ZMW",
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(
      () => useGoals({ includeArchived: true, type: "save_up" }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toMatchObject([{ targetAmount: "500.00", currentAmount: "100.00", currency: "ZMW" }]);

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/goals?includeArchived=true&type=save_up",
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("normalizes native debt payments and keeps an unavailable balance separate from zero", async () => {
    const debt = {
      id: goalId, type: "pay_down", currency: "USD", status: null, isCompleted: null,
      progressAvailability: "unavailable", targetAmount: null, currentAmount: null, originalBalance: null,
      debtAccountId: null, linkedAccountId: null, monthlyProjection: null, minimumPayment: usd("0.00"),
    };
    const pricedDebt = {
      ...debt, id: "debt-with-visible-amounts", debtAccountId: "debt-account", status: "on_track", isCompleted: false,
      progressAvailability: "available", targetAmount: usd("500.00"), currentAmount: usd("0.00"),
      originalBalance: usd("500.00"), monthlyPayment: usd("25.75"), oneTimePayment: usd("12.34"),
    };
    endpointFetch.mockResolvedValue(mockFetchResponse({ success: true, data: [debt, pricedDebt] }));
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoals(), { wrapper });

    await waitFor(() => expect(result.current.data).toMatchObject([
      { ...debt, minimumPayment: "0.00" },
      { ...pricedDebt, targetAmount: "500.00", currentAmount: "0.00", originalBalance: "500.00",
        minimumPayment: "0.00", monthlyPayment: "25.75", oneTimePayment: "12.34" },
    ]));
    const [hidden, priced] = result.current.data!;
    expect(buildPayDownDraft(hidden)).toMatchObject({ debtAccountId: "", minimumPayment: "0.00", monthlyPayment: "" });
    expect(buildPayDownDraft(priced)).toMatchObject({
      debtAccountId: "debt-account", minimumPayment: "0.00", monthlyPayment: "25.75", oneTimePayment: "12.34",
    });
  });

  it("fetches goals summary", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          saveUp: {
            total: 1,
            onTrack: 1,
            behind: 0,
            atRisk: 0,
            completed: 0,
            totalSaved: { amount: "100.00", currency: "ZMW" },
            totalTarget: { amount: "500.00", currency: "ZMW" },
            overallProgress: 20,
          },
          payDown: {
            total: 0,
            totalDebt: { amount: "0.00", currency: "ZMW" },
            totalPaid: { amount: "0.00", currency: "ZMW" },
            projectedInterest: { amount: "0.00", currency: "ZMW" },
            onTrack: 0,
            behind: 0,
          },
          recentActivity: [],
          upcomingMilestones: [],
        },
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoalsSummary(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/goals/summary",
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches a goal by id", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          id: goalId,
          name: "Emergency Fund",
          type: "save_up",
          goalType: "emergency_fund",
          targetAmount: usd("500.00"),
          currentAmount: usd("100.00"),
          currency: "USD",
          monthlyProjection: usd("20.50"),
          percentComplete: 20,
          remaining: 400,
          isCompleted: false,
          isArchived: false,
          status: "on_track",
          startDate: "2026-01-01",
        },
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoal(goalId), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const goal = result.current.data!;
    expect(goal).toMatchObject({ targetAmount: "500.00", currentAmount: "100.00", monthlyProjection: "20.50",
      currency: "USD", percentComplete: 20, remaining: 400 });
    expect(buildSaveUpDraft(goal).targetAmount).toBe("500.00");
    expect(buildInvestmentDraft({ ...goal, type: "investment" }).targetAmount).toBe("500.00");
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}`,
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches household assignments", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: "assign-1",
            goalId,
            accountId: "22222222-2222-2222-2222-222222222222",
            assignmentType: "full_balance",
            autoUpdate: true,
            createdAt: "2026-01-20",
            updatedAt: "2026-01-20",
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoalAssignmentsAll(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/goals/assignments",
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches available funds", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            accountId: "account-1",
            accountName: "Savings",
            balance: "100.00",
            assignedAmount: "25.00",
            availableAmount: "75.00",
            currency: "ZMW",
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useAvailableFunds(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/goals/available-funds",
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches goal projection", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          availability: "available",
          monthlyProjection: { amount: "75.00", currency: "ZMW" },
          projectedCompletionDate: "2026-12-31",
          status: "on_track",
          monthsRemaining: 12,
        },
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoalProjection(goalId), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/projection`,
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches goal contributions", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: "contrib-1",
            goalId,
            amount: "20.00",
            date: "2026-01-20",
            createdAt: "2026-01-20",
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoalContributions(goalId), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/contributions`,
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches goal transfers for a goal", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: "transfer-1",
            fromGoalId: goalId,
            toGoalId: "goal-2",
            amount: "15.00",
            createdAt: "2026-01-20",
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoalTransfersForGoal(goalId), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/transfers`,
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches goal transactions", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: "link-1",
            transactionId: "tx-1",
            goalId,
            amount: "10.00",
            linkType: "contribution",
            linkedAt: "2026-01-20",
            transaction: {
              id: "tx-1",
              accountId: "account-1",
              householdId: "house-123",
              date: "2026-01-20",
              name: "Deposit",
              amount: "10.00",
              type: "income",
            },
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useGoalTransactions(goalId), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/transactions`,
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches transaction goal links", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: "link-1",
            transactionId: "tx-1",
            goalId,
            amount: "10.00",
            linkType: "contribution",
            linkedAt: "2026-01-20",
            goal: {
              id: goalId,
              name: "Emergency Fund",
              type: "save_up",
            },
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useTransactionGoalLinks("tx-1"), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/transactions/tx-1/goals",
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("fetches goal activity with query params", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: [
          {
            id: "activity-1",
            goalId,
            activityType: "goal_created",
            createdAt: "2026-01-20",
          },
        ],
      })
    );

    const { wrapper } = createWrapper();
    const { result } = renderHook(
      () => useGoalActivity(goalId, { limit: 5, offset: 10 }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/activity?limit=5&offset=10`,
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("creates a goal and invalidates cache", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          id: goalId,
          name: "Emergency Fund",
          type: "save_up",
          targetAmount: "100.00",
          currentAmount: "0.00",
          currency: "ZMW",
        },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useCreateGoal(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        name: "Emergency Fund",
        type: "save_up",
        goalType: "emergency_fund",
        targetAmount: { amount: "100.00", currency: "ZMW" },
      });
    });

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/goals",
      expect.objectContaining({ method: "POST" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.all })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Goal created" })
    );
  });

  it("updates a goal and invalidates caches", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          id: goalId,
          name: "Updated Goal",
          type: "save_up",
          targetAmount: usd("150.00"),
          currentAmount: usd("10.00"),
          currency: "USD",
          status: "on_track",
          isCompleted: false,
          isArchived: false,
          startDate: "2026-01-01",
        },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useUpdateGoal(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        id: goalId,
        data: { name: "Updated Goal", targetAmount: usd("150.00") },
      });
    });

    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ name: "Updated Goal", targetAmount: usd("150.00") }) })
    );
    await waitFor(() => expect(result.current.data).toMatchObject({
      id: goalId, currency: "USD", targetAmount: "150.00", currentAmount: "10.00", status: "on_track",
    }));
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.detail(goalId) })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.summary() })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Goal updated" })
    );
  });

  it("restarts an unfinished first detail read after a confirmed goal edit", async () => {
    const first = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    const path = `/api/goals/${goalId}`;
    const original = {
      id: goalId, name: "Before edit", type: "save_up", currency: "USD",
      targetAmount: usd("100.00"), currentAmount: usd("10.00"),
      status: "on_track", isCompleted: false, isArchived: false, startDate: "2026-01-01",
    };
    const updated = { ...original, name: "After edit", targetAmount: usd("150.00") };
    const getSignals: Array<AbortSignal | null | undefined> = [];
    endpointFetch.mockImplementation(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (String(input) !== path) throw new Error("Unexpected goal fixture request");
      if (options?.method === "PUT") return mockFetchResponse({ success: true, data: updated });
      getSignals.push(options?.signal);
      return getSignals.length === 1 ? first.promise : current.promise;
    });

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => ({
      detail: useGoal(goalId),
      edit: useUpdateGoal(),
    }), { wrapper });
    try {
      await waitFor(() => expect(getSignals).toHaveLength(1));
      await act(async () => {
        await result.current.edit.mutateAsync({ id: goalId, data: { name: updated.name } });
      });
      await waitFor(() => expect(getSignals).toHaveLength(2));
      expect(getSignals[0]?.aborted).toBe(true);
      expect(result.current.detail.needsPostWriteRefresh).toBe(true);

      await act(async () => { first.resolve(mockFetchResponse({ success: true, data: original })); });
      expect(result.current.detail.data).toBeUndefined();
      expect(result.current.detail.needsPostWriteRefresh).toBe(true);

      await act(async () => { current.resolve(mockFetchResponse({ success: true, data: updated })); });
      await waitFor(() => {
        expect(result.current.detail.data).toMatchObject({ name: "After edit", targetAmount: "150.00" });
        expect(result.current.detail.needsPostWriteRefresh).toBe(false);
      });
    } finally {
      first.resolve(mockFetchResponse({ success: true, data: original }));
      current.resolve(mockFetchResponse({ success: true, data: updated }));
    }
  });

  it("preserves the hidden-goal edit refusal without publishing a mutation result", async () => {
    const message = "This goal's progress includes sources you cannot see, so you cannot add to it or edit it.";
    endpointFetch.mockResolvedValue(new Response(JSON.stringify({
      success: false, error: { code: "CONFLICT", message },
    }), { status: 409 }));
    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useUpdateGoal(), { wrapper });

    await act(async () => {
      await expect(result.current.mutateAsync({ id: goalId, data: { name: "Edited name" } }))
        .rejects.toMatchObject({ status: 409, message });
    });
    expect(result.current.data).toBeUndefined();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("deletes a goal and invalidates list cache", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({ success: true, data: { message: "Deleted" } })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useDeleteGoal(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync(goalId);
    });

    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}`,
      expect.objectContaining({ method: "DELETE" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.all })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Goal deleted" })
    );
  });

  it("assigns an account and invalidates caches", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          assignment: {
            id: "assign-1",
            accountId: "22222222-2222-2222-2222-222222222222",
            assignmentType: "full_balance",
            autoUpdate: true,
            createdAt: "2026-01-20",
            updatedAt: "2026-01-20",
          },
          goal: {
            id: goalId,
            name: "Emergency Fund",
            type: "save_up",
            targetAmount: "100.00",
            currentAmount: "10.00",
            currency: "ZMW",
            createdAt: "2026-01-20",
            updatedAt: "2026-01-20",
            householdId: "house-123",
            status: "on_track",
            isCompleted: false,
            isArchived: false,
            startDate: "2026-01-01",
          },
        },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useAssignAccountForGoal(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        goalId,
        data: {
          accountId: "22222222-2222-2222-2222-222222222222",
          assignmentType: "full_balance",
          autoUpdate: true,
        },
      });
    });

    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/assign-account`,
      expect.objectContaining({ method: "POST" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.assignments(goalId) })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.availableFunds() })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Account assigned" })
    );
  });

  it("adds a contribution and invalidates caches", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          goal: {
            id: goalId,
            name: "Emergency Fund",
            type: "save_up",
            targetAmount: "100.00",
            currentAmount: "20.00",
            currency: "ZMW",
            status: "on_track",
            isCompleted: false,
            isArchived: false,
            startDate: "2026-01-01",
            householdId: "house-123",
            createdAt: "2026-01-20",
            updatedAt: "2026-01-20",
          },
          contribution: {
            id: "contrib-1",
            goalId,
            amount: "20.00",
            date: "2026-01-20",
            createdAt: "2026-01-20",
          },
        },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useAddContribution(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        id: goalId,
        data: {
          amount: { amount: "20.00", currency: "ZMW" },
        },
      });
    });

    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/contribute`,
      expect.objectContaining({ method: "POST" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.contributions(goalId) })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.summary() })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Contribution added" })
    );
  });

  it("links a transaction and invalidates caches", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          link: {
            id: "link-1",
            transactionId: "tx-1",
            goalId,
            amount: "10.00",
            linkType: "contribution",
            linkedAt: "2026-01-20",
          },
          goal: {
            id: goalId,
            name: "Emergency Fund",
            type: "save_up",
            targetAmount: "100.00",
            currentAmount: "10.00",
            currency: "ZMW",
            status: "on_track",
            isCompleted: false,
            isArchived: false,
            startDate: "2026-01-01",
            householdId: "house-123",
            createdAt: "2026-01-20",
            updatedAt: "2026-01-20",
          },
        },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useLinkTransaction(goalId), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        transactionId: "tx-1",
        linkType: "contribution",
        amount: { amount: "10.00", currency: "ZMW" },
      });
    });

    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/transactions`,
      expect.objectContaining({ method: "POST" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.transactions(goalId) })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.transactionLinks("tx-1") })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Transaction linked" })
    );
  });

  it("unlinks a transaction and invalidates caches", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: { message: "Transaction unlinked" },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useUnlinkTransactionFromGoal(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync({ goalId, transactionId: "tx-1" });
    });
    await waitFor(() => expect(result.current.data).toEqual({ message: "Transaction unlinked" }));

    expect(mockFetch).toHaveBeenCalledWith(
      `/api/goals/${goalId}/transactions/tx-1`,
      expect.objectContaining({ method: "DELETE" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.transactions(goalId) })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.transactionLinks("tx-1") })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Transaction unlinked" })
    );
  });

  it("transfers between goals and invalidates caches", async () => {
    const mockFetch = endpointFetch;
    mockFetch.mockResolvedValue(
      mockFetchResponse({
        success: true,
        data: {
          transfer: {
            id: "transfer-1",
            fromGoalId: "goal-1",
            toGoalId: "goal-2",
            amount: "10.00",
            createdAt: "2026-01-20",
          },
          fromGoal: { id: "goal-1", name: "From Goal", currency: "USD", currentAmount: usd("0.00"), targetAmount: usd("100.00") },
          toGoal: { id: "goal-2", name: "To Goal", currency: "USD", currentAmount: null, targetAmount: usd("100.00"),
            status: null, progressAvailability: "unavailable", linkedAccountId: null },
        },
      })
    );

    const { wrapper, queryClient } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useTransferBetweenGoals(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        fromGoalId: "goal-1",
        toGoalId: "goal-2",
        amount: usd("10.00"),
      });
    });
    await waitFor(() => expect(result.current.data).toMatchObject({
      transfer: { id: "transfer-1", amount: "10.00" },
      fromGoal: { id: "goal-1", currency: "USD", currentAmount: "0.00", targetAmount: "100.00" },
      toGoal: { id: "goal-2", currency: "USD", currentAmount: null, targetAmount: "100.00", linkedAccountId: null,
        status: null, progressAvailability: "unavailable" },
    }));

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/goals/transfers",
      expect.objectContaining({ method: "POST" })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: goalKeys.transfers() })
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Transfer completed" })
    );
  });
});
