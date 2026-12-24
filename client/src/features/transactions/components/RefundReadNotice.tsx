import { Button } from "@/components/ui/button";

interface RefundReadNoticeProps {
  message: string;
  /** Rows are still shown beside it, so it need not interrupt. */
  isQuiet?: boolean;
  onRetry: () => void;
}

/** Says why refund rows are missing or old, with a way to read them again. */
export function RefundReadNotice({ message, isQuiet = false, onRetry }: RefundReadNoticeProps) {
  return (
    <div className="space-y-2 text-sm">
      <p role={isQuiet ? "status" : "alert"} className={isQuiet ? "text-muted-foreground" : undefined}>{message}</p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button>
    </div>
  );
}
