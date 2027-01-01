import {
  fetchGoalsSummary,
  goalKeys,
  useGoals,
  type Goal,
  type GoalsSummaryResponse,
} from "@/hooks/useGoals";
import { isGoalListRefused } from "@/hooks/goal-list-refusals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiError } from "@/lib/api";
import { useId, useMemo, useState } from "react";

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

const goalListSummaryRefusals = new WeakMap<object, number>();

export function useGoalListSummary(list: ReturnType<typeof useGoals>) {
  const client = useQueryClient();
  const instance = useId();
  const [acceptedList, setAcceptedList] = useState({ data: list.data, revision: 0 });
  // Query structural sharing keeps the reference for identical list content.
  // A changed list must start its own read, even if the content changes back.
  const listChanged = acceptedList.data !== list.data;
  const revision = acceptedList.revision + Number(listChanged);
  if (listChanged) setAcceptedList({ data: list.data, revision });

  // A remount also needs its own key while an earlier transport may still finish.
  const queryKey = [...goalKeys.summary(), "current-list", instance, revision];
  const summary = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const entry = client.getQueryCache().find({ queryKey, exact: true });
      try {
        return await fetchGoalsSummary();
      } catch (error) {
        const status = (error as ApiError | null)?.status;
        if (entry && !signal.aborted && (status === 401 || status === 403 || status === 404)) {
          goalListSummaryRefusals.set(entry, entry.state.dataUpdateCount);
        }
        throw error;
      }
    },
    enabled: list.isSuccess,
    gcTime: 0,
  });
  const entry = client.getQueryCache().find({ queryKey, exact: true });
  const refusedAt = entry && goalListSummaryRefusals.get(entry);
  // A later transient error still holds the old data. Only an accepted success
  // on this key can make it visible again.
  const refused = !!entry && refusedAt !== undefined && entry.state.dataUpdateCount <= refusedAt;
  const data = list.isSuccess && !refused ? summary.data : undefined;
  // While the list itself cannot be read, its total cannot be checked either.
  const listFailed = list.isError && list.fetchStatus === "idle";
  const checking = !data && !listFailed && (!list.isSuccess || summary.isPending || summary.fetchStatus !== "idle");

  return {
    data,
    checking,
    failed: listFailed || (list.isSuccess && summary.fetchStatus === "idle" && (summary.isError || refused)),
    retry: () => {
      void (list.isSuccess ? summary : list).refetch({ cancelRefetch: false });
    },
  };
}

export function useGoalsData() {
  const list = useGoals(goalListParams);
  const { data: goals, isLoading, error, refetch } = list;
  const accessRefused = isGoalListRefused(useQueryClient(), goalKeys.list(goalListParams));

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
    /** The last goals read are still shown; the newest refresh failed. */
    isStale: !!error && !!goals && !accessRefused,
    refetch,
    saveUpGoals,
    payDownGoals,
    goalsOnTrack,
  };
}
