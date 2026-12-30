import { format } from "date-fns";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { ProtectedImage } from "@/components/session/ProtectedImage";
import { formatCurrency } from "@/lib/format";
import { parseMoneyInputNumber } from "@/lib/money";

export const receiptCardSchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string().datetime(),
  matchStatus: z.string(),
  ocrStatus: z.string(),
  ocrData: z.object({ merchantName: z.string().optional(), amount: z.string().optional(), currency: z.string().optional() }).nullable(),
  imageUrl: z.string(),
  thumbnailUrl: z.string().nullable(),
}).refine(receipt => receipt.imageUrl === `/api/receipts/${receipt.id}/ocr-image` &&
  (receipt.thumbnailUrl === null || receipt.thumbnailUrl === `/api/receipts/${receipt.id}/thumbnail`));

type ReceiptCard = z.infer<typeof receiptCardSchema>;

function ReceiptStatus({ matchStatus, ocrStatus }: Pick<ReceiptCard, "matchStatus" | "ocrStatus">) {
  if (matchStatus === "matched") {
    return <Badge variant="secondary" className="bg-blue-100 text-blue-800 hover:bg-blue-100 dark:bg-blue-900/30 dark:text-blue-300">Matched</Badge>;
  }
  if (ocrStatus === "pending") {
    return <Badge variant="outline" className="border-yellow-500 text-yellow-600 dark:text-yellow-400">Scanning</Badge>;
  }
  if (ocrStatus === "completed") {
    return <Badge variant="secondary" className="bg-green-100 text-green-800 hover:bg-green-100 dark:bg-green-900/30 dark:text-green-300">Ready</Badge>;
  }
  return <Badge variant="outline">Pending</Badge>;
}

export function ReceiptCards({ receipts, onSelect }: { receipts: ReceiptCard[]; onSelect: (id: string) => void }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 p-6">
      {receipts.map(receipt => {
        const merchantName = receipt.ocrData?.merchantName || "Unknown Merchant";
        const amount = parseMoneyInputNumber(receipt.ocrData?.amount);
        const date = format(new Date(receipt.createdAt), "MMM d, yyyy");
        // A scan rarely says its currency. Use the amount with no symbol in that case.
        const formattedAmount = amount === null ? "" : formatCurrency(amount, receipt.ocrData?.currency ?? "");
        return (
          <button
            key={receipt.id}
            type="button"
            onClick={() => onSelect(receipt.id)}
            className="group relative border rounded-lg overflow-hidden cursor-pointer hover:border-primary/50 transition-all shadow-sm hover:shadow-md bg-card text-left w-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            aria-label={`View receipt from ${merchantName}${formattedAmount ? `, ${formattedAmount}` : ""}, uploaded ${date}`}
          >
            <div className="aspect-3/4 bg-muted relative overflow-hidden">
              <ProtectedImage
                src={receipt.thumbnailUrl ?? receipt.imageUrl}
                alt={`Receipt from ${merchantName}${formattedAmount ? ` for ${formattedAmount}` : ""}`}
                className="w-full h-full object-cover transition-transform group-hover:scale-105"
                loading="lazy"
              />
              <div className="absolute top-2 right-2">
                <ReceiptStatus matchStatus={receipt.matchStatus} ocrStatus={receipt.ocrStatus} />
              </div>
            </div>
            <div className="p-3">
              <div className="font-medium truncate">{merchantName}</div>
              <div className="flex justify-between items-center mt-1 text-sm text-muted-foreground">
                <span>{date}</span>
                {formattedAmount && <span className="font-semibold text-foreground">{formattedAmount}</span>}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
