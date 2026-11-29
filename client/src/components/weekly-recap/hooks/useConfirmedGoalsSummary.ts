import { useQuery } from "@tanstack/react-query";
import { fetchGoalsSummary, goalKeys } from "@/hooks/useGoals";
import type { HttpError } from "@/lib/queryClient";

/** The server refused this member the goals summary: their access changed. */
const HTTP_FORBIDDEN = 403;

/**
 * C3-30: the Goals step stays mounted while the recap re-checks access, so the
 * goals summary it shows must be one requested after the latest confirmation
 * (`confirmedAt`, the recap query's fetch time).
 *
 * A10: the query is keyed to that confirmation and runs only while the recap
 * is confirmed. A request started before a confirmation belongs to the earlier
 * key, so its answer can never be shown for the new one, even when it arrives
 * after it. (A shared key would let the new fetch join that in-flight request.)
 * `isFresh` is false until this confirmation's request has settled; a failed
 * request settles too, and the query's own `isError` carries it to the step.
 * A background refetch that fails after this key's data arrived keeps that
 * data, which still belongs to this confirmation, so the step shows the error
 * only when it has no figures. A refusal (403) is not such a failure: the
 * member's access changed (implicit membership selection refuses this way
 * while the session refresh it triggers is pending), so `isRefused` withdraws
 * the figures even though this key still holds data.
 */
export function useConfirmedGoalsSummary(withheld: boolean, confirmedAt: number) {
  const query = useQuery({
    queryKey: [...goalKeys.summary(), "recap-confirmation", confirmedAt],
    queryFn: fetchGoalsSummary,
    enabled: !withheld,
    // A key outlives its confirmation only while it is shown.
    gcTime: 0,
  });
  const isRefused = (query.error as HttpError | null)?.status === HTTP_FORBIDDEN;
  return { ...query, isRefused, isFresh: !withheld && (query.isSuccess || query.isError) };
}
