import { Button } from "@/components/ui/button";
import type { MerchantMergeHistoryItem } from "@/hooks/use-settings";
import type { MerchantsSectionState } from "../hooks/useMerchantsSectionState";

/** Why an entry can no longer be undone, or null while it can. */
function closedReason(entry: MerchantMergeHistoryItem): string | null {
  if (!entry.canUndo) return "Undone";
  if (entry.undoExpiresAt && new Date(entry.undoExpiresAt).getTime() <= Date.now()) {
    return "Undo period ended";
  }
  return null;
}

type MergeHistoryPanelProps = {
  state: MerchantsSectionState;
};

export function MergeHistoryPanel({ state }: MergeHistoryPanelProps) {
  const { data, mutations } = state;
  const history = data.mergeHistory.data || [];

  if (history.length === 0) return null;

  return (
    <div className="mb-6 rounded-lg border bg-muted/30 p-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold">Recent merges</p>
          <p className="text-xs text-muted-foreground">
            You can undo a merge for 30 days.
          </p>
        </div>
      </div>
      <div className="mt-3 space-y-2">
        {history.map((entry) => {
          const target = entry.targetMerchantName || "Target merchant";
          const closed = closedReason(entry);
          return (
            <div
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-background p-2 text-sm"
            >
              <span>
                {entry.sourceMerchantName} {"->"} {target}
              </span>
              {closed ? (
                <span className="text-xs text-muted-foreground">{closed}</span>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Undo merge of ${entry.sourceMerchantName} into ${target}`}
                  onClick={() => mutations.undoMerge.mutate(entry.id)}
                  disabled={mutations.undoMerge.isPending}
                >
                  Undo
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
