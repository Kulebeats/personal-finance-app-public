/**
 * Transaction Mutations Hook
 *
 * Handles bulk operations and mutation logic for transactions page.
 */

import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { transactionsApi } from "@/lib/api";
import { refreshTransactionAffectedReads } from "@/lib/linked-goal-refresh";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { toast } from "sonner";

const BULK_DELETE_UNCONFIRMED = "Could not verify the result of the deletion requests";

/** A row the server refused is never counted as done. */
function announceBulkResult(changed: number, submitted: number, done: string, failed: string): void {
  if (changed === 0) toast.error(failed);
  else if (changed < submitted) toast.warning(`${changed} of ${submitted} transactions ${done}. Check the others and try again.`);
  else toast.success(`${changed} ${changed === 1 ? "transaction" : "transactions"} ${done}`);
}

async function refreshBulkTagReads(queryClient: QueryClient, operation: OperationLifetime | null | undefined) {
  const isCurrent = () => captureOperationLifetime() === operation && operation?.active !== false;
  if (!isCurrent()) return;
  // The editor replaces all tags, so even its first read needs to be after this write.
  await queryClient.cancelQueries({ queryKey: ["tags", "transaction"] });
  if (isCurrent()) void queryClient.invalidateQueries({ queryKey: ["tags"] });
}

export function useTransactionBulkMutations(
  clearSelection: () => void,
  clearSelectionIfCurrent: (submitted: ReadonlySet<string>) => void,
) {
  const queryClient = useQueryClient();

  const bulkReviewMutation = useMutation({
    mutationFn: (ids: string[]) =>
      transactionsApi.bulkReview(ids, true),
    onMutate: captureOperationLifetime,
    onSuccess: ({ successCount }, ids) => {
      announceBulkResult(successCount, ids.length, "marked as reviewed", "Failed to mark transactions as reviewed");
      if (successCount > 0) clearSelection();
    },
    onError: () => toast.error("Failed to mark transactions as reviewed"),
    onSettled: (_data, _error, _variables, operation) => {
      void refreshTransactionAffectedReads(queryClient, operation);
    },
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: (selection: ReadonlySet<string>) => transactionsApi.bulkDelete(Array.from(selection)),
    onMutate: captureOperationLifetime,
    retry: false,
    meta: { suppressErrorToast: true },
    onSuccess: (data, submitted) => {
      if (
        !data ||
        submitted.size === 0 ||
        data.totalCount !== submitted.size ||
        !Number.isInteger(data.successCount) ||
        data.successCount < 0 ||
        data.successCount > data.totalCount
      ) {
        toast.error(BULK_DELETE_UNCONFIRMED);
        return;
      }

      // A transfer can remove both legs, and a request can fail after a delete commits.
      const { successCount, totalCount } = data;
      const requestLabel = totalCount === 1 ? "deletion request" : "deletion requests";
      const message = `${successCount} of ${totalCount} ${requestLabel} confirmed`;
      if (successCount === 0) {
        toast.error(message);
      } else if (successCount < totalCount) {
        toast.warning(message);
      } else {
        toast.success(message);
      }
    },
    onError: () => toast.error(BULK_DELETE_UNCONFIRMED),
    onSettled: (_data, _error, submitted, operation) => {
      clearSelectionIfCurrent(submitted);
      void refreshTransactionAffectedReads(queryClient, operation);
    },
  });

  const bulkCategorizeMutation = useMutation({
    mutationFn: ({ ids, categoryId }: { ids: string[]; categoryId: string }) =>
      transactionsApi.bulkUpdateCategory(ids, categoryId),
    onMutate: captureOperationLifetime,
    onSuccess: ({ successCount }, { ids }) => {
      announceBulkResult(successCount, ids.length, "categorized", "Failed to update categories");
      if (successCount > 0) clearSelection();
    },
    onError: () => toast.error("Failed to update categories"),
    onSettled: (_data, _error, _variables, operation) => {
      void refreshTransactionAffectedReads(queryClient, operation);
    },
  });

  const bulkTagMutation = useMutation({
    mutationFn: ({ ids, tagIds }: { ids: string[]; tagIds: string[] }) =>
      transactionsApi.bulkAddTags(ids, tagIds),
    onMutate: captureOperationLifetime,
    onSuccess: ({ successCount }, { ids }) => {
      announceBulkResult(successCount, ids.length, "tagged", "Failed to add tags");
      if (successCount > 0) clearSelection();
    },
    onError: () => toast.error("Failed to add tags"),
    onSettled: (_data, _error, _variables, operation) => {
      void refreshBulkTagReads(queryClient, operation);
      void refreshTransactionAffectedReads(queryClient, operation);
    },
  });

  return {
    bulkReviewMutation,
    bulkDeleteMutation,
    bulkCategorizeMutation,
    bulkTagMutation,
  };
}
