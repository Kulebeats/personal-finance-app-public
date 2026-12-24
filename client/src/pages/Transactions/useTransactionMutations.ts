/**
 * Transaction Mutations Hook
 *
 * Handles bulk operations and mutation logic for transactions page.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { transactionsApi } from "@/lib/api";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import { toast } from "sonner";

const BULK_DELETE_UNCONFIRMED = "Could not confirm which transactions were deleted";

export function useTransactionBulkMutations(clearSelection: () => void) {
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
    mutationFn: (ids: string[]) => transactionsApi.bulkDelete(ids),
    retry: false,
    meta: { suppressErrorToast: true },
    onSuccess: (data, ids) => {
      if (
        !data ||
        ids.length === 0 ||
        data.totalCount !== ids.length ||
        !Number.isInteger(data.successCount) ||
        data.successCount < 0 ||
        data.successCount > data.totalCount
      ) {
        toast.error(BULK_DELETE_UNCONFIRMED);
        return;
      }

      const { successCount, totalCount } = data;
      if (successCount === 0) {
        toast.error("No transactions were deleted");
      } else if (successCount < totalCount) {
        toast.warning(`Deleted ${successCount} of ${totalCount} transactions`);
      } else {
        toast.success(`${successCount} ${successCount === 1 ? "transaction" : "transactions"} deleted`);
      }
    },
    onError: () => toast.error(BULK_DELETE_UNCONFIRMED),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      invalidateReportsForChange(queryClient, "transaction");
      clearSelection();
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
