/**
 * A contribution paid from an account, as one server write: the expense and its
 * link to the goal commit together or not at all (#245, Astra round 2). A refusal
 * leaves nothing behind, so the same request (same key) can simply be sent again.
 */
import { useQueryClient } from "@tanstack/react-query";
import type { ApiError } from "@/lib/api";
import { useHouseholdActionMutation } from "@/hooks/household-action-online";
import { refreshGoalContributionReports } from "@/lib/goal-contribution-report-refresh";
import { invalidateGoalsAfterWrite } from "@/lib/goal-detail-freshness";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { normalizeGoalResult, type GoalWire } from "../goalMoney";
import { transactionKeys } from "@/hooks/useTransactions";
import { accountKeys } from "@/hooks/useAccounts";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import type { MoneyDto } from "@shared/money";

export interface AccountContributionInput {
  accountId: string;
  /** In the account's own currency. */
  amount: MoneyDto;
  date: string;
  reason?: string;
  /** Count the expense in the budget under this category; otherwise it is excluded. */
  categoryId?: string;
  confirmOverfund?: boolean;
  /** One per contribution: a repeat of the same request returns the first result. */
  idempotencyKey: string;
}

interface AccountContributionResponse {
  success: boolean;
  data: { transactionId: string; replayed: boolean; goal: GoalWire };
}

/** The server's over-fund refusal: a 409 that a confirmation can answer. */
export function isOverfundRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as ApiError).status === 409 && /Confirm overfunding/.test(error.message);
}

/** The goal is bound as it is sent, and an offline send is refused: a queued one could reach a goal chosen later. */
export function useContributeFromAccount(goalId: string) {
  const queryClient = useQueryClient();
  const mutation = useHouseholdActionMutation({
    mutationFn: async ({ goalId, input }: { goalId: string; input: AccountContributionInput }, admission) => {
      const res = await admission.send<AccountContributionResponse>(`/goals/${goalId}/contributions/from-account`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      return normalizeGoalResult(res.data);
    },
    onMutate: captureOperationLifetime,
    onSuccess: (_result, _variables, operation) => {
      // Transaction invalidation below already refreshes the savings breakdown.
      refreshGoalContributionReports(queryClient, operation, false);
      void invalidateGoalsAfterWrite(queryClient);
      queryClient.invalidateQueries({ queryKey: transactionKeys.all });
      queryClient.invalidateQueries({ queryKey: accountKeys.all });
      queryClient.invalidateQueries({ queryKey: ["budgets"] });
      invalidateReportsForChange(queryClient, "transaction");
    },
  });
  return {
    isPending: mutation.isPending,
    mutateAsync: (input: AccountContributionInput) => mutation.mutateAsync({ goalId, input }),
  };
}
