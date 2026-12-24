import type { QueryClient } from "@tanstack/react-query";

type GoalWriteKey = readonly ["goals"] | readonly ["goals", "detail", string];

const writeRefreshes = new WeakMap<object, { minimumUpdateCount: number }>();

export function goalDetailWriteRefresh(entry: object) {
  return writeRefreshes.get(entry);
}

/** Supersede an old overview only when a confirmed write changed its inputs. */
export function invalidateGoalsAfterWrite(
  client: QueryClient,
  queryKey: GoalWriteKey = ["goals"],
) {
  const detailPrefix = queryKey.length === 1 ? ["goals", "detail"] : queryKey;
  for (const entry of client.getQueryCache().findAll({ queryKey: detailPrefix })) {
    writeRefreshes.set(entry, { minimumUpdateCount: Infinity });
  }
  return client.invalidateQueries({ queryKey });
}
