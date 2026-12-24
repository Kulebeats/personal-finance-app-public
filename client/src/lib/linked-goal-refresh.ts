import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { invalidateGoalsAfterWrite } from "./goal-detail-freshness";
import { captureOperationLifetime, type OperationLifetime } from "./operation-lifetime";

const goalReads = { queryKey: ["goals"] };
const linkedGoalReads = [goalReads, { queryKey: ["reports", "goals-progress"] }];
const transactionAffectedReads: QueryFilters[] = [
  { queryKey: ["transactions"] },
  { queryKey: ["accounts"] },
  { queryKey: ["budgets"] },
  { queryKey: ["categories"] },
  goalReads,
  {
    queryKey: ["reports"],
    // Export queries describe existing jobs and files, independent of live ledger totals.
    predicate: ({ queryKey }) => queryKey[1] !== "exports" && queryKey[1] !== "export",
  },
];

type RefreshOperation = OperationLifetime | null | undefined;

export function refreshLinkedGoalReads(queryClient: QueryClient, operation: RefreshOperation): Promise<void> {
  return refreshReads(queryClient, operation, linkedGoalReads);
}

export function refreshTransactionAffectedReads(queryClient: QueryClient, operation: RefreshOperation): Promise<void> {
  return refreshReads(queryClient, operation, transactionAffectedReads);
}

async function refreshReads(
  queryClient: QueryClient,
  operation: RefreshOperation,
  filters: QueryFilters[],
): Promise<void> {
  const isCurrent = () => captureOperationLifetime() === operation && operation?.active !== false;
  if (!isCurrent()) return;

  // Invalidation alone can join an older GET that has not produced its first value.
  await Promise.all(filters.map((reads) => queryClient.cancelQueries(reads)));
  if (!isCurrent()) return;

  for (const reads of filters) {
    if (reads === goalReads) void invalidateGoalsAfterWrite(queryClient);
    else void queryClient.invalidateQueries(reads);
  }
}
