import { useRef } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { transactionsApi, type ListTransactionsParams } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { downloadProtectedBlob } from "@/lib/protected-media";

interface ExportState {
  /** False until the filters name the member they are for. */
  isReady: boolean;
  /** True when the list has loaded and nothing matches. */
  isEmpty: boolean;
}

/** Downloads every transaction the filters match, not only the rows the list has loaded. */
export function useTransactionExport(
  filters: Omit<ListTransactionsParams, "limit" | "offset">,
  { isReady, isEmpty }: ExportState,
) {
  const isExporting = useRef(false);

  return async () => {
    if (isExporting.current) return;
    if (!isReady) { toast.info("Transactions are still loading. Please try again in a moment."); return; }
    if (isEmpty) { toast.info("No transactions to export"); return; }
    isExporting.current = true;
    const progress = toast.loading("Preparing your export…");
    try {
      const operation = captureOperationLifetime();
      const file = await transactionsApi.exportCsv(filters, operation);
      downloadProtectedBlob(file, `transactions_${format(new Date(), "yyyy-MM-dd")}.csv`, operation);
      toast.success("Your transactions have been downloaded.", { id: progress });
    } catch (error) {
      toast.error(userErrorMessage(error, "Unable to export your transactions. Please try again."), { id: progress });
    } finally {
      isExporting.current = false;
    }
  };
}
