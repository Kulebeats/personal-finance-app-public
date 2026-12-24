import {
  fetchGoalsSummary,
  goalKeys,
  useGoals,
  type Goal,
  type GoalsSummaryResponse,
} from "@/hooks/useGoals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

export type { GoalsSummaryResponse };

// Function to sort goals by priority
function sortGoalsByPriority(list: Goal[]) {
  return [...list].sort((a, b) => {
    const priorityA = a.priority ?? 0;
    const priorityB = b.priority ?? 0;
    if (priorityA !== priorityB) {
      return priorityA - priorityB;
    }
    return a.name.localeCompare(b.name);
  });
}

const goalListParams = { includeArchived: false, includeCompleted: true };

export function useGoalListSummary(list: ReturnType<typeof useGoals>) {
  const client = useQueryClient();
  const listKey = goalKeys.list(goalListParams);
  const acceptedUpdates = client.getQueryState(listKey)?.dataUpdateCount ?? 0;
  const listConfirmed = list.isSuccess && list.fetchStatus === "idle";
  // Each confirmed list has its own summary read. An older in-flight result can
  // contain progress the new list withholds and must stay under its old key.
  const summary = useQuery({
    queryKey: [...goalKeys.summary(), "current-list", list.dataUpdatedAt, acceptedUpdates],
    queryFn: fetchGoalsSummary,
    enabled: listConfirmed,
    gcTime: 0,
  });
  const checking = !listConfirmed || summary.isPending || summary.fetchStatus !== "idle";

  return {
    data: !checking && summary.isSuccess ? summary.data : undefined,
    checking,
    failed: !checking && summary.isError,
    retry: () => {
      if (listConfirmed) void summary.refetch({ cancelRefetch: false });
    },
  };
}

export function useGoalsData() {
  const list = useGoals(goalListParams);
  const { data: goals, isLoading, error, refetch } = list;

  const { saveUpGoals, payDownGoals, goalsOnTrack } = useMemo(() => {
    const list = goals ?? [];
    const saveUp = sortGoalsByPriority(
      list.filter((goal) => goal.type === "save_up")
    );
    const payDown = sortGoalsByPriority(
      list.filter((goal) => goal.type === "pay_down")
    );
    const onTrack = list.filter(
      (goal) => goal.status === "on_track" || goal.status === "completed"
    ).length;

    return {
      saveUpGoals: saveUp,
      payDownGoals: payDown,
      goalsOnTrack: onTrack,
    };
  }, [goals]);

  return {
    goals,
    list,
    isLoading,
    error,
    refetch,
    saveUpGoals,
    payDownGoals,
    goalsOnTrack,
  };
}
