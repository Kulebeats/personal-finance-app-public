import type { QueryClient } from "@tanstack/react-query";
import { captureOperationLifetime, type OperationLifetime } from "./operation-lifetime";

const linkedGoalReads = [
  { queryKey: ["goals"] },
  { queryKey: ["reports", "goals-progress"] },
];

export async function refreshLinkedGoalReads(
  queryClient: QueryClient,
  operation: OperationLifetime | null | undefined,
): Promise<void> {
  const isCurrent = () => captureOperationLifetime() === operation && operation?.active !== false;
  if (!isCurrent()) return;

  // Invalidation alone can join an older GET that has not produced its first value.
  await Promise.all(linkedGoalReads.map((reads) => queryClient.cancelQueries(reads)));
  if (!isCurrent()) return;

  for (const reads of linkedGoalReads) void queryClient.invalidateQueries(reads);
}
