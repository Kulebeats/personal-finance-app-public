import type { QueryClient } from "@tanstack/react-query";
import { captureOperationLifetime } from "./operation-lifetime";

type GoalWriteKey = readonly ["goals"] | readonly ["goals", "detail", string];

const writeRefreshes = new WeakMap<object, { minimumUpdateCount: number }>();

export function goalDetailWriteRefresh(entry: object) {
  return writeRefreshes.get(entry);
}

/** Supersede an old overview only when a confirmed write changed its inputs. */
export async function invalidateGoalsAfterWrite(
  client: QueryClient,
  queryKey: GoalWriteKey = ["goals"],
) {
  const operation = captureOperationLifetime();
  const detailPrefix = queryKey.length === 1 ? ["goals", "detail"] : queryKey;
  for (const entry of client.getQueryCache().findAll({ queryKey: detailPrefix })) {
    writeRefreshes.set(entry, { minimumUpdateCount: Infinity });
  }
  // invalidateQueries can join a pre-write fetch when there is no cached value.
  await client.cancelQueries({ queryKey: detailPrefix });
  if (captureOperationLifetime() !== operation || operation?.active === false) return;
  await client.invalidateQueries({ queryKey });
}
