/**
 * ExportHistory Component
 *
 * Table showing export history for the household
 */

import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { downloadProtectedResource, reportProtectedMediaError } from "@/lib/protected-media";
import { Download, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatExportRange } from "../utils/reportFormatters";
import { getReportsExportDownloadUrl } from "@/hooks/use-reports";
import type { ReportsExportItem } from "@shared/reports";
import { isCurrentExportOperation } from "../hooks/useReportExportHistory";

interface ExportHistoryProps {
  exports?: ReportsExportItem[];
  isLoading: boolean;
  isPaused?: boolean;
  onRetry?: () => void;
  canDownload?: (id: string) => boolean;
  onClose: () => void;
}

export function ExportHistory({
  exports,
  isLoading,
  isPaused,
  onRetry,
  canDownload,
  onClose,
}: ExportHistoryProps) {
  return (
    <Card className="p-4 shadow-sm">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Export history
          </h3>
          <p className="text-xs text-muted-foreground">
            Recent exports for this household.
          </p>
        </div>
        <button
          onClick={onClose}
          className="text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          Close
        </button>
      </div>

      {isPaused ? (
        <p role="status" className="text-sm text-muted-foreground">Waiting for a connection to load export history.</p>
      ) : isLoading ? (
        <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
          Loading export history...
        </div>
      ) : !exports ? (
        <div className="space-y-2 text-sm">
          <p role="alert">Unable to load export history.</p>
          {onRetry && <Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry</Button>}
        </div>
      ) : exports.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground uppercase">
              <tr className="border-b border-border">
                <th className="py-2 text-left font-medium">Type</th>
                <th className="py-2 text-left font-medium">Range</th>
                <th className="py-2 text-right font-medium">Records</th>
                <th className="py-2 text-right font-medium">Status</th>
                <th className="py-2 text-right font-medium">Created</th>
                <th className="py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {exports.map((item) => {
                const createdLabel = item.createdAt ? new Date(
                  item.createdAt
                ).toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                }) : "--";
                const statusClass = cn(
                  "px-2 py-0.5 rounded-full text-xs font-medium",
                  item.status === "completed"
                    ? "bg-emerald-50 text-emerald-700"
                    : item.status === "failed"
                      ? "bg-rose-50 text-rose-700"
                      : "bg-muted/60 text-muted-foreground"
                );

                return (
                  <tr
                    key={item.id}
                    className="border-b border-border last:border-b-0"
                  >
                    <td className="py-2 font-medium">{item.exportType}</td>
                    <td className="py-2 text-muted-foreground">
                      {formatExportRange(
                        item.dateRangeStart,
                        item.dateRangeEnd
                      )}
                    </td>
                    <td className="py-2 text-right">
                      {item.recordCount ?? "--"}
                    </td>
                    <td className="py-2 text-right">
                      <span className={statusClass}>{item.status}</span>
                    </td>
                    <td className="py-2 text-right text-muted-foreground">
                      {createdLabel}
                    </td>
                    <td className="py-2 text-right">
                      {item.status === "completed" && item.id ? (
                        <button
                          type="button"
                          onClick={() => {
                            if (canDownload && !canDownload(item.id)) return;
                            const operation = captureOperationLifetime();
                            void downloadProtectedResource(getReportsExportDownloadUrl(item.id), undefined, operation).catch(error => {
                              if (isCurrentExportOperation(operation)) reportProtectedMediaError(error);
                            });
                          }}
                          className="inline-flex items-center gap-1 text-xs text-primary hover:text-primary/80"
                        >
                          <Download className="w-3 h-3" />
                          Download
                        </button>
                      ) : (
                        <span className="text-xs text-muted-foreground">--</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          No exports yet. Use the Export button to generate a report.
        </div>
      )}
    </Card>
  );
}
