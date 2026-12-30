import React, { useId, useState } from "react";
import { Download, FileJson, Loader2 } from "lucide-react";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDownloadPersonalExport,
  usePersonalExports,
  useRequestPersonalExport,
  type PersonalExportHistoryItem,
} from "@/hooks/usePersonalDataExport";
import type { PersonalExportStatus } from "@shared/personal-data-export";

const RECENT_EXPORT_LIMIT = 5;

const STATUS_LABEL: Record<PersonalExportStatus, string> = {
  queued: "Queued",
  running: "Preparing",
  ready: "Ready",
  expired: "Expired",
  failed: "Failed",
  revoked: "No longer available",
};

const STATUS_DETAIL: Record<Exclude<PersonalExportStatus, "ready">, string> = {
  queued: "Waiting to start. This list updates by itself",
  running: "Being prepared. This list updates by itself",
  expired: STATUS_LABEL.expired,
  failed: "Could not be prepared. Request it again",
  revoked: STATUS_LABEL.revoked,
};

const formatDate = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : "Unknown";

interface ExportRowProps {
  item: PersonalExportHistoryItem;
  downloadDisabled: boolean;
  onDownload: (item: PersonalExportHistoryItem) => void;
}

function ExportRow({ item, downloadDisabled, onDownload }: Readonly<ExportRowProps>) {
  return (
    <li className="flex items-center gap-3 p-3 rounded-lg bg-muted/50">
      <FileJson className="w-5 h-5 text-muted-foreground shrink-0" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium">Requested {formatDate(item.createdAt)}</p>
        <p className="text-xs text-muted-foreground">
          {item.status === "ready" ? `Available until ${formatDate(item.expiresAt)}` : STATUS_DETAIL[item.status]}
          {item.recordCount !== null ? ` · ${item.recordCount} records` : ""}
        </p>
      </div>
      <Badge variant={item.status === "ready" ? "secondary" : "outline"}>{STATUS_LABEL[item.status]}</Badge>
      {item.status === "ready" && (
        <Button
          size="sm"
          variant="outline"
          disabled={downloadDisabled}
          onClick={() => onDownload(item)}
          aria-label={`Download the export requested ${formatDate(item.createdAt)}`}
        >
          <Download className="w-4 h-4 mr-1" aria-hidden="true" />
          Download
        </Button>
      )}
    </li>
  );
}

/** Request and download a copy of your own data (DPA right of access). */
export function PersonalDataExportCard() {
  const [showAll, setShowAll] = useState(false);
  const historyId = useId();
  const { data: exports, isPending, isError, errorUpdateCount, fetchStatus, needsRefresh, online, refetch } = usePersonalExports();
  const requestExport = useRequestPersonalExport();
  const { isPending: isDownloading, download } = useDownloadPersonalExport();
  // Retrying the first read returns the query to pending until the GET settles.
  const listFailed = isError || (isPending && errorUpdateCount > 0);

  return (
    <SettingsCard
      title="Your data"
      description="Download a copy of your profile and the household data you can see as one ZIP file: a JSON document plus a CSV sheet for each section, covering accounts, transactions, categories, goals, budgets, recurring rules, investment holdings and activity, government bonds and treasury bills, receipt details, tags, saved views, your assistant conversations and your weekly recap feedback. Other members' private data is never included. Each file can be downloaded for 7 days."
      action={
        <Button onClick={requestExport.request} disabled={!online || requestExport.isPending || needsRefresh}>
          {requestExport.isPending ? (
            <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="w-4 h-4 mr-2" aria-hidden="true" />
          )}
          {requestExport.isPending ? "Preparing export…" : "Export my data"}
        </Button>
      }
    >
      {!online && (
        <p role="status" className="py-2 text-sm text-muted-foreground">
          Connect to the internet to request or download an export.
        </p>
      )}
      {listFailed ? (
        <div className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive" role="alert">
          <span>Your previous exports could not be loaded.</span>
          <Button type="button" size="sm" variant="outline" disabled={fetchStatus !== "idle"}
            onClick={() => { void refetch({ cancelRefetch: false }); }}>
            Retry
          </Button>
        </div>
      ) : isPending && !exports ? (
        <Skeleton className="h-12 w-full" />
      ) : !exports || exports.length === 0 ? (
        <p role={needsRefresh && online ? "status" : undefined} className="text-sm text-muted-foreground py-2">
          {needsRefresh
            ? (online ? "Checking your exports…" : "Your export list will refresh when you reconnect.")
            : "You have not exported your data yet."}
        </p>
      ) : (
        <div className="space-y-2">
          <ul id={historyId} className="space-y-2" aria-label="Your data exports">
            {(showAll ? exports : exports.slice(0, RECENT_EXPORT_LIMIT)).map((item) => (
              <ExportRow
                key={item.id}
                item={item}
                downloadDisabled={!online || isDownloading || needsRefresh}
                onDownload={download}
              />
            ))}
          </ul>
          {exports.length > RECENT_EXPORT_LIMIT && (
            <Button type="button" size="sm" variant="outline" aria-controls={historyId} aria-expanded={showAll}
              onClick={() => setShowAll(current => !current)}>
              {showAll ? "Show fewer exports" : "Show more exports"}
            </Button>
          )}
        </div>
      )}
    </SettingsCard>
  );
}
