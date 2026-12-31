/**
 * Goal Hooks
 *
 * TanStack Query hooks for goals.
 */

import { userErrorMessage } from "@/lib/errorCopy";
import { refreshGoalContributionReports } from "@/lib/goal-contribution-report-refresh";
import { goalDetailWriteRefresh, invalidateGoalsAfterWrite } from "@/lib/goal-detail-freshness";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import type { MoneyDto } from "@shared/money";
import { normalizeGoal, normalizeGoalResult, type GoalWire } from "@/features/goals/goalMoney";
import type { GoalWithProgress } from "@/features/goals/types";
export type { Goal, GoalWithProgress } from "@/features/goals/types";

export type GoalType = "save_up" | "pay_down" | "investment";
export type GoalStatus = "on_track" | "behind" | "at_risk" | "completed";
export type PayoffMethod = "avalanche" | "snowball" | "custom";
export type AssignmentType = "full_balance" | "partial_balance";
export type TransactionLinkType = "contribution" | "spending";

export type SaveUpGoalType =
  | "vacation"
  | "emergency_fund"
  | "down_payment"
  | "wedding"
  | "vehicle"
  | "home_improvement"
  | "special_event"
  | "education"
  | "other";

export type PayDownGoalType =
  | "credit_card"
  | "student_loan"
  | "car_loan"
  | "mortgage"
  | "personal_loan"
  | "medical_debt"
  | "other";

export type InvestmentGoalType =
  | "retirement"
  | "wealth_building"
  | "education"
  | "property"
  | "other";

export interface GoalAccountAssignment {
  id: string;
  goalId: string;
  accountId: string;
  assignmentType: AssignmentType;
  partialAmount?: string | null;
  autoUpdate: boolean;
  createdAt: string;
  updatedAt: string;
  accountName?: string | null;
  accountBalance?: string | null;
  accountCurrency?: string | null;
  accountType?: string | null;
}

export interface GoalAccountAssignmentWithGoal extends GoalAccountAssignment {
  goalName?: string | null;
  goalType?: GoalType | null;
  goalCurrency?: string | null;
}

export interface GoalContribution {
  id: string;
  goalId: string;
  amount: string;
  date: string;
  notes?: string | null;
  transactionId?: string | null;
  /** A correction takes back the contribution `correctsContributionId` names. */
  kind?: "contribution" | "correction";
  correctsContributionId?: string | null;
  createdAt: string;
}

export interface GoalTransfer {
  id: string;
  householdId: string;
  fromGoalId: string;
  toGoalId: string;
  /** Null when the transfer touches a goal whose progress you cannot see. */
  amount: MoneyDto | string | null;
  reason?: string | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface TransactionGoalLink {
  id: string;
  transactionId: string;
  goalId: string;
  amount: string;
  linkType: TransactionLinkType;
  linkedAt: string;
  linkedBy?: string | null;
}

export interface TransactionGoalLinkWithTransaction
  extends TransactionGoalLink {
  transaction: {
    id: string;
    accountId: string;
    householdId: string;
    date: string;
    name: string;
    amount: string;
    type: string;
    categoryId?: string | null;
    merchantId?: string | null;
    notes?: string | null;
  };
}

export interface TransactionGoalLinkWithGoal extends TransactionGoalLink {
  goal: {
    id: string;
    name: string;
    type: GoalType;
    goalType?: string | null;
    icon?: string | null;
    color?: string | null;
    customImageUrl?: string | null;
  };
}

export interface GoalActivityLogEntry {
  id: string;
  goalId: string;
  activityType: string;
  amount?: string | null;
  previousBalance?: string | null;
  newBalance?: string | null;
  metadata?: Record<string, unknown> | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface GoalProjection {
  /** "unavailable" when the goal's sources are hidden or a price or rate is missing; every field is then null. */
  availability: "available" | "unavailable";
  monthlyProjection: MoneyDto | null;
  projectedCompletionDate: string | null;
  status: GoalStatus | null;
  monthsRemaining: number | null;
}

export interface GoalsSummaryResponse {
  saveUp: {
    total: number;
    onTrack: number;
    behind: number;
    atRisk: number;
    completed: number;
    totalSaved: MoneyDto;
    totalTarget: MoneyDto;
    overallProgress: number;
    /** Goals left out of the totals: no rate to the household currency (A-09). */
    excludedCount?: number;
  };
  payDown: {
    total: number;
    totalDebt: MoneyDto;
    totalPaid: MoneyDto;
    /** Null when a debt has no recorded rate or payment, or its payment never clears it. */
    projectedInterest: MoneyDto | null;
    onTrack: number;
    behind: number;
    excludedCount?: number;
  };
  investment?: {
    total: number;
    totalSaved: MoneyDto;
    totalTarget: MoneyDto;
    excludedCount?: number;
  };
  recentActivity: Array<{
    goalId: string;
    goalName: string;
    activityType: string;
    amount: MoneyDto | null;
    createdAt: string | null;
  }>;
  upcomingMilestones: Array<{
    goalId: string;
    goalName: string;
    milestone: string;
    daysAway: number;
  }>;
}

export interface PaymentScheduleItem {
  month: number;
  interest: number;
  principal: number;
  balance: number;
}

export interface PayoffScenario {
  monthlyPayment: number;
  payoffDate: string | null;
  totalInterest: number;
  totalPayment: number;
  monthsToPayoff: number | null;
  interestSavedVsMinimum: number | null;
  schedule: PaymentScheduleItem[];
}

export interface PayoffScenariosResponse {
  minimum: PayoffScenario;
  current: PayoffScenario;
  accelerated: PayoffScenario;
  aggressive: PayoffScenario;
  custom?: PayoffScenario;
}

export interface AvailableFundsResponse {
  accountId: string;
  accountName: string;
  balance: string;
  currency: string;
  assignedAmount: string;
  availableAmount: string;
}

export interface GoalImageUpload {
  id: string;
  url: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: string | null;
  uploadedBy?: string | null;
}

export interface CreateSaveUpGoalInput {
  type: "save_up";
  goalType: SaveUpGoalType | string;
  name: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  customImageUrl?: string | null;
  targetAmount: MoneyDto;
  targetDate?: string | null;
  startDate?: string;
  spendingReducesProgress?: boolean;
  priority?: number;
  notes?: string | null;
}

export interface CreatePayDownGoalInput {
  type: "pay_down";
  goalType: PayDownGoalType | string;
  name: string;
  debtAccountId: string;
  interestRate: string;
  minimumPayment: MoneyDto;
  monthlyPayment: MoneyDto;
  oneTimePayment?: MoneyDto | null;
  payoffMethod?: PayoffMethod;
  priority?: number;
  notes?: string | null;
}

export interface CreateInvestmentGoalInput {
  type: "investment";
  goalType: InvestmentGoalType | string;
  name: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  customImageUrl?: string | null;
  targetAmount: MoneyDto;
  targetDate?: string | null;
  startDate?: string;
  linkedAccountId?: string | null;
  progressSource?: "contributions" | "holdings";
  expectedReturn?: string;
  inflationRate?: string;
  priority?: number;
  notes?: string | null;
}

export type CreateGoalInput =
  | CreateSaveUpGoalInput
  | CreatePayDownGoalInput
  | CreateInvestmentGoalInput;
export type UpdateGoalInput = Partial<
  Omit<CreateSaveUpGoalInput, "type"> &
    Omit<CreatePayDownGoalInput, "type"> &
    Omit<CreateInvestmentGoalInput, "type">
>;

export interface AddContributionInput {
  amount: MoneyDto;
  date?: string;
  notes?: string;
  transactionId?: string;
  /** NEW-29: required to take the goal past its target. */
  confirmOverfund?: boolean;
}

export interface AssignAccountInput {
  accountId: string;
  assignmentType: AssignmentType;
  partialAmount?: MoneyDto | null;
  autoUpdate?: boolean;
}

export interface GoalTransferInput {
  fromGoalId: string;
  toGoalId: string;
  amount: MoneyDto;
  reason?: string | null;
  /** NEW-29 / goals QA F5: required to take the receiving goal past its target. */
  confirmOverfund?: boolean;
}

export interface LinkTransactionInput {
  transactionId: string;
  linkType: TransactionLinkType;
  /** Must be in the transaction's own currency. */
  amount?: MoneyDto;
  /** Needed when an explicit contribution would take the goal past its target. */
  confirmOverfund?: boolean;
}

export interface DebtStrategyInput {
  method: "snowball" | "avalanche";
  debts: Array<{
    id: string;
    balance: number;
    rate: number;
    minPayment: number;
  }>;
}

// API response types
interface ApiResponse<T> {
  success: boolean;
  data: T;
}

// CSRF-aware API helper (attaches x-csrf-token + self-heals on stale token).
import { apiCall, type ApiError } from "@/lib/api";
import { noteGoalListRefusal } from "./goal-list-refusals";

// Query keys
export const goalKeys = {
  all: ["goals"] as const,
  listRoot: () => [...goalKeys.all, "list"] as const,
  list: (params?: {
    includeArchived?: boolean;
    includeCompleted?: boolean;
    type?: GoalType;
    status?: GoalStatus;
  }) => [...goalKeys.all, "list", params] as const,
  detail: (id: string) => [...goalKeys.all, "detail", id] as const,
  contributions: (id: string) =>
    [...goalKeys.all, "contributions", id] as const,
  summary: () => [...goalKeys.all, "summary"] as const,
  assignments: (id: string) => [...goalKeys.all, "assignments", id] as const,
  assignmentsAll: () => [...goalKeys.all, "assignments-all"] as const,
  availableFunds: () => [...goalKeys.all, "available-funds"] as const,
  images: () => [...goalKeys.all, "images"] as const,
  transfers: () => [...goalKeys.all, "transfers"] as const,
  transfersForGoal: (id: string) => [...goalKeys.all, "transfers", id] as const,
  transactions: (id: string) => [...goalKeys.all, "transactions", id] as const,
  transactionLinks: (transactionId: string) =>
    [...goalKeys.all, "transaction-links", transactionId] as const,
  activityRoot: (id: string) => [...goalKeys.all, "activity", id] as const,
  activity: (id: string, options?: { limit?: number; offset?: number }) =>
    [...goalKeys.all, "activity", id, options] as const,
  projection: (id: string) => [...goalKeys.all, "projection", id] as const,
  payoff: (id: string) => [...goalKeys.all, "payoff", id] as const,
  payoffScenarios: (id: string, terms?: string) =>
    [...goalKeys.all, "payoff-scenarios", id, ...(terms === undefined ? [] : [terms])] as const,
};

// Hooks
export function useGoals(params?: {
  includeArchived?: boolean;
  includeCompleted?: boolean;
  type?: GoalType;
  status?: GoalStatus;
}) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: goalKeys.list(params),
    queryFn: async ({ queryKey }) => {
      const query = new URLSearchParams();
      if (params?.includeArchived) query.set("includeArchived", "true");
      if (params?.includeCompleted) query.set("includeCompleted", "true");
      if (params?.type) query.set("type", params.type);
      if (params?.status) query.set("status", params.status);
      const queryStr = query.toString();
      const res = await apiCall<ApiResponse<GoalWire[]>>(
        `/goals${queryStr ? `?${queryStr}` : ""}`
      ).catch((error: unknown) => {
        noteGoalListRefusal(queryClient, queryKey, error);
        throw error;
      });
      return res.data.map(normalizeGoal);
    },
    staleTime: 30_000,
  });
}

// Keep a refused detail withdrawn until a current GET succeeds, even after
// an observer remounts or its next request fails for a different reason.
const goalDetailRecoveryUpdates = new WeakMap<object, number>();
const ordinaryGoalAuthorityRevisions = new WeakMap<object, number>();

type GoalDetailReadOptions =
  | { observeOnly: true }
  | {
    milestoneNoticeId: string;
    noticeRevision: number;
    ordinaryRevision: number;
    enabled: boolean;
  };

export function useGoal(id: string, options?: GoalDetailReadOptions) {
  const client = useQueryClient();
  const passive = options && "observeOnly" in options;
  const milestone = options && "milestoneNoticeId" in options ? options : undefined;
  // A notice and its verified inputs get their own detail read. Keep the detail
  // prefix so writes invalidate the ordinary detail and this observer together.
  const queryKey = milestone ? [
    ...goalKeys.detail(id), "milestone",
    milestone.milestoneNoticeId, milestone.noticeRevision, milestone.ordinaryRevision,
  ] as const : goalKeys.detail(id);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const entry = client.getQueryCache().find({ queryKey, exact: true });
      const writeRefresh = entry && goalDetailWriteRefresh(entry);
      const reviseOrdinaryAuthority = () => {
        if (entry && !milestone && !signal.aborted) {
          ordinaryGoalAuthorityRevisions.set(entry, (ordinaryGoalAuthorityRevisions.get(entry) ?? 0) + 1);
        }
      };
      try {
        const res = await apiCall<ApiResponse<GoalWire<GoalWithProgress>>>(`/goals/${id}`, { signal });
        const goal = normalizeGoal(res.data);
        if (goal.progressAvailability !== "available" || goal.currentAmount == null || goal.targetAmount == null) {
          reviseOrdinaryAuthority();
        }
        if (entry && writeRefresh && !signal.aborted) {
          // Only a read started after this write can release its overview.
          writeRefresh.minimumUpdateCount = entry.state.dataUpdateCount + 1;
        }
        if (entry && !signal.aborted && entry.state.dataUpdateCount < (goalDetailRecoveryUpdates.get(entry) ?? 0)) {
          // Wait until the query accepts the response before showing its data.
          goalDetailRecoveryUpdates.set(entry, entry.state.dataUpdateCount + 1);
        }
        return goal;
      } catch (error) {
        const status = (error as ApiError | null)?.status;
        if (entry && !signal.aborted && (status === 401 || status === 403 || status === 404)) {
          goalDetailRecoveryUpdates.set(entry, Infinity);
          reviseOrdinaryAuthority();
        }
        throw error;
      }
    },
    enabled: !!id && !passive && (milestone?.enabled ?? true),
    ...(milestone ? { gcTime: 0, refetchOnMount: "always" as const } : {}),
  });
  const entry = client.getQueryCache().find({ queryKey, exact: true });
  const recoveryUpdate = entry ? goalDetailRecoveryUpdates.get(entry) : undefined;
  const writeRefresh = entry && goalDetailWriteRefresh(entry);
  return {
    ...query,
    isAccessDenied: !!entry && recoveryUpdate !== undefined && entry.state.dataUpdateCount < recoveryUpdate,
    needsPostWriteRefresh: !!entry && !!writeRefresh &&
      entry.state.dataUpdateCount < writeRefresh.minimumUpdateCount,
    isInvalidated: entry?.state.isInvalidated ?? false,
    authorityRevision: entry ? ordinaryGoalAuthorityRevisions.get(entry) ?? 0 : 0,
  };
}

export async function fetchGoalsSummary(): Promise<GoalsSummaryResponse> {
  const res = await apiCall<ApiResponse<GoalsSummaryResponse>>("/goals/summary");
  return res.data;
}

export function useGoalsSummary() {
  return useQuery({
    queryKey: goalKeys.summary(),
    queryFn: fetchGoalsSummary,
    staleTime: 30_000,
  });
}

export function useGoalProjection(id: string) {
  return useQuery({
    queryKey: goalKeys.projection(id),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalProjection>>(
        `/goals/${id}/projection`
      );
      return res.data;
    },
    enabled: !!id,
  });
}

export function useGoalContributions(id: string) {
  return useQuery({
    queryKey: goalKeys.contributions(id),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalContribution[]>>(
        `/goals/${id}/contributions`
      );
      return res.data;
    },
    enabled: !!id,
  });
}

export function useGoalAssignments(id: string) {
  return useQuery({
    queryKey: goalKeys.assignments(id),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalAccountAssignment[]>>(
        `/goals/${id}/assignments`
      );
      return res.data;
    },
    enabled: !!id,
  });
}

export function useGoalAssignmentsAll() {
  return useQuery({
    queryKey: goalKeys.assignmentsAll(),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalAccountAssignmentWithGoal[]>>(
        "/goals/assignments"
      );
      return res.data;
    },
  });
}

export function useAvailableFunds() {
  return useQuery({
    queryKey: goalKeys.availableFunds(),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<AvailableFundsResponse[]>>(
        "/goals/available-funds"
      );
      return res.data;
    },
  });
}

export function useGoalImages() {
  return useQuery({
    queryKey: goalKeys.images(),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalImageUpload[]>>(
        "/goals/images"
      );
      return res.data;
    },
  });
}

export function useUploadGoalImage() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("file", file);

      const res = await apiCall<ApiResponse<{ image: GoalImageUpload }>>(
        "/goals/images",
        { method: "POST", body: formData }
      );
      return res.data.image;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: goalKeys.images() });
      toast({
        title: "Image uploaded",
        description: "Goal image is ready to use.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to upload image",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useGoalTransfers() {
  return useQuery({
    queryKey: goalKeys.transfers(),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalTransfer[]>>(
        "/goals/transfers"
      );
      return res.data;
    },
  });
}

export function useGoalTransfersForGoal(id: string) {
  return useQuery({
    queryKey: goalKeys.transfersForGoal(id),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<GoalTransfer[]>>(
        `/goals/${id}/transfers`
      );
      return res.data;
    },
    enabled: !!id,
  });
}

export function useGoalTransactions(id: string) {
  return useQuery({
    queryKey: goalKeys.transactions(id),
    queryFn: async () => {
      const res = await apiCall<
        ApiResponse<TransactionGoalLinkWithTransaction[]>
      >(`/goals/${id}/transactions`);
      return res.data;
    },
    enabled: !!id,
  });
}

export function useTransactionGoalLinks(transactionId: string) {
  return useQuery({
    queryKey: goalKeys.transactionLinks(transactionId),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<TransactionGoalLinkWithGoal[]>>(
        `/transactions/${transactionId}/goals`
      );
      return res.data;
    },
    enabled: !!transactionId,
  });
}

export function useGoalActivity(
  id: string,
  options?: { limit?: number; offset?: number }
) {
  return useQuery({
    queryKey: goalKeys.activity(id, options),
    queryFn: async () => {
      const query = new URLSearchParams();
      if (options?.limit !== undefined) {
        query.set("limit", String(options.limit));
      }
      if (options?.offset !== undefined) {
        query.set("offset", String(options.offset));
      }
      const queryStr = query.toString();
      const res = await apiCall<ApiResponse<GoalActivityLogEntry[]>>(
        `/goals/${id}/activity${queryStr ? `?${queryStr}` : ""}`
      );
      return res.data;
    },
    enabled: !!id,
  });
}

export function useCreateGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (data: CreateGoalInput) => {
      const res = await apiCall<ApiResponse<GoalWire>>("/goals", {
        method: "POST",
        body: JSON.stringify(data),
      });
      return normalizeGoal(res.data);
    },
    onSuccess: (goal) => {
      void invalidateGoalsAfterWrite(queryClient);
      toast({
        title: "Goal created",
        description: `${goal.name} has been added.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to create goal",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useUpdateGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ id, data }: { id: string; data: UpdateGoalInput }) => {
      const res = await apiCall<ApiResponse<GoalWire>>(`/goals/${id}`, {
        method: "PUT",
        body: JSON.stringify(data),
      });
      return normalizeGoal(res.data);
    },
    onSuccess: (goal) => {
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goal.id));
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      toast({
        title: "Goal updated",
        description: `${goal.name} has been updated.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to update goal",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useBulkUpdateGoalPriority() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (
      updates: Array<{ id: string; priority: number }>
    ): Promise<void> => {
      await Promise.all(
        updates.map((update) =>
          apiCall<ApiResponse<GoalWire>>(`/goals/${update.id}`, {
            method: "PUT",
            body: JSON.stringify({ priority: update.priority }),
          })
        )
      );
    },
    onSuccess: () => {
      void invalidateGoalsAfterWrite(queryClient);
      toast({
        title: "Priorities updated",
        description: "Goal order has been saved.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to update priorities",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useAddContribution() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({
      id,
      data,
    }: {
      id: string;
      data: AddContributionInput;
    }) => {
      const res = await apiCall<
        ApiResponse<{ goal: GoalWire; contribution: GoalContribution }>
      >(`/goals/${id}/contribute`, {
        method: "POST",
        body: JSON.stringify(data),
      });
      return normalizeGoalResult(res.data);
    },
    onMutate: captureOperationLifetime,
    onSuccess: (result, { id }, operation) => {
      refreshGoalContributionReports(queryClient, operation, result.goal.type === "save_up");
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(id));
      queryClient.invalidateQueries({ queryKey: goalKeys.contributions(id) });
      queryClient.invalidateQueries({ queryKey: goalKeys.activityRoot(id) });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({
        title: "Contribution added",
        description: `Added to ${result.goal.name}.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to add contribution",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useAssignAccount(goalId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (data: AssignAccountInput) => {
      const res = await apiCall<
        ApiResponse<{ assignment: GoalAccountAssignment; goal: GoalWire }>
      >(`/goals/${goalId}/assign-account`, {
        method: "POST",
        body: JSON.stringify(data),
      });
      return normalizeGoalResult(res.data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: goalKeys.assignments(goalId) });
      queryClient.invalidateQueries({ queryKey: goalKeys.assignmentsAll() });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.availableFunds() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Account assigned" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to assign account",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useUpdateAssignment(goalId: string, accountId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (data: Partial<AssignAccountInput>) => {
      const res = await apiCall<
        ApiResponse<{ assignment: GoalAccountAssignment; goal: GoalWire }>
      >(`/goals/${goalId}/accounts/${accountId}`, {
        method: "PUT",
        body: JSON.stringify(data),
      });
      return normalizeGoalResult(res.data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: goalKeys.assignments(goalId) });
      queryClient.invalidateQueries({ queryKey: goalKeys.assignmentsAll() });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.availableFunds() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Assignment updated" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to update assignment",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useRemoveAssignment(goalId: string, accountId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async () => {
      const res = await apiCall<ApiResponse<{ success: boolean; goal: GoalWire }>>(
        `/goals/${goalId}/accounts/${accountId}`,
        { method: "DELETE" }
      );
      return normalizeGoalResult(res.data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: goalKeys.assignments(goalId) });
      queryClient.invalidateQueries({ queryKey: goalKeys.assignmentsAll() });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.availableFunds() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Assignment removed" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to remove assignment",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useAssignAccountForGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({
      goalId,
      data,
    }: {
      goalId: string;
      data: AssignAccountInput;
    }) => {
      const res = await apiCall<
        ApiResponse<{ assignment: GoalAccountAssignment; goal: GoalWire }>
      >(`/goals/${goalId}/assign-account`, {
        method: "POST",
        body: JSON.stringify(data),
      });
      return normalizeGoalResult(res.data);
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: goalKeys.assignments(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.assignmentsAll() });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(variables.goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.availableFunds() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Account assigned" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to assign account",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useUpdateAssignmentForGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({
      goalId,
      accountId,
      data,
    }: {
      goalId: string;
      accountId: string;
      data: Partial<AssignAccountInput>;
    }) => {
      const res = await apiCall<
        ApiResponse<{ assignment: GoalAccountAssignment; goal: GoalWire }>
      >(`/goals/${goalId}/accounts/${accountId}`, {
        method: "PUT",
        body: JSON.stringify(data),
      });
      return normalizeGoalResult(res.data);
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: goalKeys.assignments(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.assignmentsAll() });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(variables.goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.availableFunds() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Assignment updated" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to update assignment",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useRemoveAssignmentForGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({
      goalId,
      accountId,
    }: {
      goalId: string;
      accountId: string;
    }) => {
      const res = await apiCall<ApiResponse<{ success: boolean; goal: GoalWire }>>(
        `/goals/${goalId}/accounts/${accountId}`,
        { method: "DELETE" }
      );
      return normalizeGoalResult(res.data);
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: goalKeys.assignments(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.assignmentsAll() });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(variables.goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.availableFunds() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Assignment removed" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to remove assignment",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useTransferBetweenGoals() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (data: GoalTransferInput) => {
      const res = await apiCall<
        ApiResponse<{ transfer: GoalTransfer; fromGoal: GoalWire; toGoal: GoalWire }>
      >("/goals/transfers", {
        method: "POST",
        body: JSON.stringify(data),
      });
      const { fromGoal, toGoal } = res.data;
      return { ...res.data, fromGoal: normalizeGoal(fromGoal), toGoal: normalizeGoal(toGoal) };
    },
    onMutate: captureOperationLifetime,
    onSuccess: (_, variables, operation) => {
      refreshGoalContributionReports(queryClient, operation, true);
      queryClient.invalidateQueries({ queryKey: goalKeys.transfers() });
      queryClient.invalidateQueries({
        queryKey: goalKeys.transfersForGoal(variables.fromGoalId),
      });
      queryClient.invalidateQueries({
        queryKey: goalKeys.transfersForGoal(variables.toGoalId),
      });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(variables.fromGoalId));
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(variables.toGoalId));
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(variables.fromGoalId),
      });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(variables.toGoalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Transfer completed" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to transfer",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useLinkTransaction(goalId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (data: LinkTransactionInput) => {
      const res = await apiCall<
        ApiResponse<{ link: TransactionGoalLink; goal: GoalWire }>
      >(`/goals/${goalId}/transactions`, {
        method: "POST",
        body: JSON.stringify(data),
      });
      return normalizeGoalResult(res.data);
    },
    onMutate: captureOperationLifetime,
    onSuccess: (_, variables, operation) => {
      refreshGoalContributionReports(queryClient, operation, true);
      queryClient.invalidateQueries({
        queryKey: goalKeys.transactions(goalId),
      });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goalId));
      queryClient.invalidateQueries({
        queryKey: goalKeys.transactionLinks(variables.transactionId),
      });
      if (variables.linkType === "contribution") {
        queryClient.invalidateQueries({
          queryKey: goalKeys.contributions(goalId),
        });
      }
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Transaction linked" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to link transaction",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useUnlinkTransaction(goalId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (transactionId: string) => {
      const res = await apiCall<ApiResponse<{ message: string } | { success: boolean; goal: GoalWire }>>(
        `/goals/${goalId}/transactions/${transactionId}`,
        { method: "DELETE" }
      );
      return "goal" in res.data ? normalizeGoalResult(res.data) : res.data;
    },
    onMutate: captureOperationLifetime,
    onSuccess: (_, transactionId, operation) => {
      refreshGoalContributionReports(queryClient, operation, true);
      queryClient.invalidateQueries({
        queryKey: goalKeys.transactions(goalId),
      });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goalId));
      queryClient.invalidateQueries({
        queryKey: goalKeys.transactionLinks(transactionId),
      });
      queryClient.invalidateQueries({
        queryKey: goalKeys.contributions(goalId),
      });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Transaction unlinked" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to unlink transaction",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useUnlinkTransactionFromGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({
      goalId,
      transactionId,
    }: {
      goalId: string;
      transactionId: string;
    }) => {
      const res = await apiCall<ApiResponse<{ message: string } | { success: boolean; goal: GoalWire }>>(
        `/goals/${goalId}/transactions/${transactionId}`,
        { method: "DELETE" }
      );
      return "goal" in res.data ? normalizeGoalResult(res.data) : res.data;
    },
    onMutate: captureOperationLifetime,
    onSuccess: (_, variables, operation) => {
      refreshGoalContributionReports(queryClient, operation, true);
      queryClient.invalidateQueries({
        queryKey: goalKeys.transactions(variables.goalId),
      });
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(variables.goalId));
      queryClient.invalidateQueries({
        queryKey: goalKeys.transactionLinks(variables.transactionId),
      });
      queryClient.invalidateQueries({
        queryKey: goalKeys.contributions(variables.goalId),
      });
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(variables.goalId),
      });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Transaction unlinked" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to unlink transaction",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useCompleteGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiCall<ApiResponse<GoalWire>>(`/goals/${id}/complete`, {
        method: "POST",
      });
      return normalizeGoal(res.data);
    },
    onSuccess: (goal) => {
      void invalidateGoalsAfterWrite(queryClient);
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goal.id),
      });
      toast({ title: "Goal completed" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to complete goal",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useArchiveGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ id, archive }: { id: string; archive: boolean }) => {
      const res = await apiCall<ApiResponse<GoalWire>>(
        `/goals/${id}/${archive ? "archive" : "unarchive"}`,
        { method: "POST" }
      );
      return normalizeGoal(res.data);
    },
    onSuccess: (goal, { archive }) => {
      void invalidateGoalsAfterWrite(queryClient);
      queryClient.invalidateQueries({
        queryKey: goalKeys.activityRoot(goal.id),
      });
      toast({ title: archive ? "Goal archived" : "Goal restored" });
    },
    onError: (error: Error) => {
      toast({
        title: "Operation failed",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useDeleteGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (id: string) => {
      await apiCall<ApiResponse<{ message: string }>>(`/goals/${id}`, {
        method: "DELETE",
      });
    },
    onSuccess: () => {
      void invalidateGoalsAfterWrite(queryClient);
      toast({ title: "Goal deleted" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to delete goal",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

/** No plan means the member cannot see all of the debt's progress, whatever payments were asked about. */
async function withholdPayoffScenarios(client: QueryClient, goalId: string) {
  const queryKey = goalKeys.payoffScenarios(goalId);
  await client.cancelQueries({ queryKey });
  client.setQueriesData({ queryKey }, null);
  void invalidateGoalsAfterWrite(client);
}

export function useCalculatePayoff(goalId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    // Here rather than on the call, so it still runs if the goal is closed first.
    onSuccess: (plan) => plan ? undefined : withholdPayoffScenarios(queryClient, goalId),
    mutationFn: async (data: {
      monthlyPayment: number;
      oneTimePayment?: number;
    }) => {
      const res = await apiCall<ApiResponse<PayoffScenario | null>>(
        `/goals/${goalId}/calculate-payoff`,
        {
          method: "POST",
          body: JSON.stringify(data),
        }
      );
      return res.data;
    },
  });
}

/** `terms` identifies the debt's current terms; there is nothing to read until they are known. */
export function usePayoffScenarios(goalId: string, terms: string | undefined) {
  return useQuery({
    queryKey: goalKeys.payoffScenarios(goalId, terms),
    queryFn: async () => {
      const res = await apiCall<ApiResponse<PayoffScenariosResponse | null>>(
        `/goals/${goalId}/payoff-scenarios`
      );
      return res.data;
    },
    enabled: !!goalId && terms !== undefined,
  });
}

export function useDebtStrategy() {
  return useMutation({
    mutationFn: async (data: DebtStrategyInput) => {
      const res = await apiCall<ApiResponse<any>>("/goals/debt-strategy", {
        method: "POST",
        body: JSON.stringify(data),
      });
      return res.data;
    },
  });
}
