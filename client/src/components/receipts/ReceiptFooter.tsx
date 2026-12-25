import { ArrowRight, Loader2, Trash2 } from "lucide-react";

import { Button } from "../ui/button";
import { RECEIPT_REVIEW_FORM_ID } from "./ReceiptReviewForm";

type ReceiptFooterProps = {
  activeTab: string;
  receipt?: {
    ocrStatus?: string | null;
    matchStatus?: string | null;
  } | null;
  selectedAccountId: string;
  onDelete: () => void;
  isCreatingTransaction: boolean;
};

export function ReceiptFooter({
  activeTab,
  receipt,
  selectedAccountId,
  onDelete,
  isCreatingTransaction,
}: ReceiptFooterProps) {
  return (
    <div className="p-4 border-t bg-muted/10 flex flex-wrap justify-between items-center gap-2">
      <Button
        variant="ghost"
        className="text-destructive hover:text-destructive hover:bg-destructive/10"
        onClick={onDelete}
      >
        <Trash2 className="h-4 w-4 mr-2" />
        Delete Receipt
      </Button>

      {activeTab === "details" && receipt?.ocrStatus === "completed" && receipt.matchStatus !== "matched" && (
        <Button
          type="submit"
          form={RECEIPT_REVIEW_FORM_ID}
          disabled={!selectedAccountId || isCreatingTransaction}
        >
          {isCreatingTransaction && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Create Transaction
          <ArrowRight className="h-4 w-4 ml-2" />
        </Button>
      )}
    </div>
  );
}
