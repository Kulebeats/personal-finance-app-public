/**
 * Transaction Mutations Hook
 *
 * Handles bulk operations and mutation logic for transactions page.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { transactionsApi } from "@/lib/api";
import { refreshLinkedGoalReads } from "@/lib/linked-goal-refresh";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import { toast } from "sonner";

const BULK_DELETE_UNCONFIRMED = "Could not verify the result of the deletion requests";

export function useTransactionBulkMutations(
  clearSelection: () => void,
  clearSelectionIfCurrent: (submitted: ReadonlySet<string>) => void,
) {
  const queryClient = useQueryClient();

  const bulkReviewMutation = useMutation({
    mutationFn: (ids: string[]) => transactionsApi.bulkReview(ids, true),
    onSuccess: (data) => {
      toast.success(`${data.successCount} transactions marked as reviewed`);
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      invalidateReportsForChange(queryClient, "transaction");
      clearSelection();
    },
    onError: () => toast.error("Failed to mark transactions as reviewed"),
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
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      invalidateReportsForChange(queryClient, "transaction");
      clearSelectionIfCurrent(submitted);
      void refreshLinkedGoalReads(queryClient, operation);
    },
  });

  const bulkCategorizeMutation = useMutation({
    mutationFn: ({ ids, categoryId }: { ids: string[]; categoryId: string }) =>
      transactionsApi.bulkUpdateCategory(ids, categoryId),
    onSuccess: (data) => {
      toast.success(`${data.successCount} transactions categorized`);
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      invalidateReportsForChange(queryClient, "transaction");
      clearSelection();
    },
    onError: () => toast.error("Failed to update categories"),
  });

  const bulkTagMutation = useMutation({
    mutationFn: ({ ids, tagIds }: { ids: string[]; tagIds: string[] }) =>
      transactionsApi.bulkAddTags(ids, tagIds),
    onSuccess: (data) => {
      toast.success(`${data.successCount} transactions tagged`);
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      invalidateReportsForChange(queryClient, "transaction");
      clearSelection();
    },
    onError: () => toast.error("Failed to add tags"),
  });

  return {
    bulkReviewMutation,
    bulkDeleteMutation,
    bulkCategorizeMutation,
    bulkTagMutation,
  };
}
