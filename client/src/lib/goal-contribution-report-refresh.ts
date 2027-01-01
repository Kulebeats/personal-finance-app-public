import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { captureOperationLifetime, type OperationLifetime } from "./operation-lifetime";

const progress = { queryKey: ["reports", "goals-progress"] } as const;
const savingsBreakdown = { queryKey: ["reports", "subcategory-breakdown", { type: "savingsContributions" }] } as const;

export function refreshGoalContributionReports(
  client: QueryClient,
  operation: OperationLifetime | null | undefined,
  includeSavingsBreakdown: boolean,
): void {
  const isCurrent = () => captureOperationLifetime() === operation && operation?.active !== false;
  if (!isCurrent()) return;

  const filters: QueryFilters[] = includeSavingsBreakdown ? [progress, savingsBreakdown] : [progress];
  // A second write can arrive while the replacement for the first is still invalidated.
  for (const filter of filters) void client.cancelQueries(filter);
  if (!isCurrent()) return;
  for (const filter of filters) void client.invalidateQueries(filter);
}
