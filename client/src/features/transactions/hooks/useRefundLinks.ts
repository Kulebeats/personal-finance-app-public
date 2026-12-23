/** FIN-06: the refund links of one transaction, as far as this member can see them. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MoneyDto } from "@shared/money";
import { apiCall, type ApiResponse } from "@/lib/api";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import { transactionKeys } from "@/hooks/useTransactions";

export interface LinkedTransaction {
  id: string;
  name: string;
  date: string;
  amount: MoneyDto;
}

export interface RefundLinks {
  original: LinkedTransaction | null;
  refunds: LinkedTransaction[];
}

const refundLinksKey = [...transactionKeys.all, "refunds"];

export function useRefundLinks(transactionId: string) {
  return useQuery({
    queryKey: [...refundLinksKey, transactionId],
    queryFn: async () => (await apiCall<ApiResponse<RefundLinks>>(`/transactions/${transactionId}/refunds`)).data,
  });
}

interface RefundLinkChange {
  refundId: string;
  /** Null unlinks the refund. */
  originalId: string | null;
}

/** The caller shows any failure beside the control that caused it. */
export function useChangeRefundLink() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: ({ refundId, originalId }: RefundLinkChange) => apiCall<ApiResponse<RefundLinks>>(
      `/transactions/${refundId}/refund-of`,
      originalId === null
        ? { method: "DELETE" }
        : { method: "PUT", body: JSON.stringify({ originalTransactionId: originalId }) },
    ),
    // A link changes no transaction, only budget figures. Waiting for the links to be
    // read again keeps the panel from showing the old state as the result.
    onSuccess: async () => {
      void queryClient.invalidateQueries({ queryKey: ["budgets"] });
      invalidateReportsForChange(queryClient, "transaction");
      await queryClient.invalidateQueries({ queryKey: refundLinksKey });
    },
  });
}
