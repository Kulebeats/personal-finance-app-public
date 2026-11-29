import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { fetchGoalsSummary, goalKeys } from "@/hooks/useGoals";
import type { HttpError } from "@/lib/queryClient";

/** The server refused this member the goals summary: their access changed. */
const HTTP_FORBIDDEN = 403;

/**
 * E2: the confirmations whose last settled goals request was refused, per
 * QueryClient. The record is kept at the request boundary, outside React and
 * outside the query cache, so neither a missed render, a remount nor a cache
 * write can clear it; only a goals request that succeeds can.
 */
const refusedConfirmations = new WeakMap<QueryClient, ReadonlySet<number>>();
const refusedFor = (client: QueryClient): ReadonlySet<number> => refusedConfirmations.get(client) ?? new Set();
function recordOutcome(client: QueryClient, confirmedAt: number, isRefused: boolean): void {
  const current = refusedFor(client);
  if (current.has(confirmedAt) === isRefused) return;
  refusedConfirmations.set(client, isRefused
    ? new Set([...current, confirmedAt])
    : new Set([...current].filter(at => at !== confirmedAt)));
}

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
 *
 * D1 / E2: a refusal holds for this confirmation until a goals request for it
 * succeeds. The query function records the outcome synchronously as each
 * request settles, before the query's state changes: a 403 marks the
 * confirmation refused, a success clears it, and any other failure (a network
 * error, say) leaves it as it was, since it proves nothing about access. So
 * the figures stay withdrawn when a later failure replaces the 403 before the
 * step renders it, when the step remounts, and when the key's cache is written
 * without a request.
 *
 * E3: only the request React Query still awaits records its outcome. A newer
 * refetch of the same key cancels the older one and aborts its signal, so a
 * superseded request that settles late (a success React Query discards, or a
 * 403 after the newer request succeeded) leaves the record as it is.
 */
export function useConfirmedGoalsSummary(withheld: boolean, confirmedAt: number) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...goalKeys.summary(), "recap-confirmation", confirmedAt],
    queryFn: async ({ signal }) => {
      try {
        const summary = await fetchGoalsSummary();
        if (!signal.aborted) recordOutcome(client, confirmedAt, false);
        return summary;
      } catch (error) {
        if (!signal.aborted && (error as HttpError | null)?.status === HTTP_FORBIDDEN) {
          recordOutcome(client, confirmedAt, true);
        }
        throw error;
      }
    },
    enabled: !withheld,
    // A key outlives its confirmation only while it is shown.
    gcTime: 0,
  });
  const isRefused = refusedFor(client).has(confirmedAt);
  return { ...query, isRefused, isFresh: !withheld && (query.isSuccess || query.isError) };
}
