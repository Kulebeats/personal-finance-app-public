/**
 * Undoing a goal change: taking back a mistaken contribution, and reopening a
 * goal that was marked complete too early.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { goalKeys, type GoalContribution } from "@/hooks/useGoals";
import { useToast } from "@/hooks/use-toast";
import { apiCall, type ApiResponse } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { refreshGoalContributionReports } from "@/lib/goal-contribution-report-refresh";
import { invalidateGoalsAfterWrite } from "@/lib/goal-detail-freshness";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { normalizeGoal, normalizeGoalResult, type GoalWire } from "../goalMoney";

export function useReverseContribution(goalId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ contributionId, reason }: { contributionId: string; reason?: string }) => {
      const res = await apiCall<ApiResponse<{ goal: GoalWire; correction: Pick<GoalContribution, "id"> }>>(
        `/goals/${goalId}/contributions/${contributionId}/reverse`,
        { method: "POST", body: JSON.stringify({ reason }) },
      );
      return normalizeGoalResult(res.data);
    },
    onMutate: captureOperationLifetime,
    onSuccess: (result, _variables, operation) => {
      refreshGoalContributionReports(queryClient, operation, result.goal.type === "save_up");
      void invalidateGoalsAfterWrite(queryClient, goalKeys.detail(goalId));
      queryClient.invalidateQueries({ queryKey: goalKeys.contributions(goalId) });
      queryClient.invalidateQueries({ queryKey: goalKeys.activityRoot(goalId) });
      queryClient.invalidateQueries({ queryKey: goalKeys.summary() });
      queryClient.invalidateQueries({ queryKey: goalKeys.listRoot() });
      toast({ title: "Contribution reversed" });
    },
    onError: (error: Error) => {
      // Another member may have reversed or linked it since this list was read.
      queryClient.invalidateQueries({ queryKey: goalKeys.contributions(goalId) });
      queryClient.invalidateQueries({ queryKey: goalKeys.transactions(goalId) });
      toast({
        title: "Failed to reverse contribution",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}

export function useReopenGoal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiCall<ApiResponse<GoalWire>>(`/goals/${id}/reopen`, { method: "POST" });
      return normalizeGoal(res.data);
    },
    onSuccess: () => {
      void invalidateGoalsAfterWrite(queryClient);
      toast({ title: "Goal reopened" });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to reopen goal",
        description: userErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });
}
