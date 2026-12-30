import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ApiError } from "@/lib/api";

/** The update count a list held when its access was refused, kept with the cached list itself. */
const refusals = new WeakMap<object, number>();

/** Remembers a refusal of access, so the goals read before it stay hidden wherever the list is opened next. */
export function noteGoalListRefusal(client: QueryClient, queryKey: QueryKey, error: unknown) {
  const status = (error as ApiError | null)?.status;
  const entry = client.getQueryCache().find({ queryKey, exact: true });
  if (entry && (status === 401 || status === 403 || status === 404)) refusals.set(entry, entry.state.dataUpdateCount);
}

/** True from a refusal until a read succeeds. A later network failure still holds the old goals, so it does not clear it. */
export function isGoalListRefused(client: QueryClient, queryKey: QueryKey): boolean {
  const entry = client.getQueryCache().find({ queryKey, exact: true });
  const refusedAt = entry && refusals.get(entry);
  return !!entry && refusedAt !== undefined && entry.state.dataUpdateCount <= refusedAt;
}
