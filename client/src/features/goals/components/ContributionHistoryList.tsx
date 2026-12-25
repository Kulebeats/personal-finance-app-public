import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { GoalContribution } from "@/hooks/useGoals";
import { parseMoney } from "@/lib/utils";
import { goalTargetDateFormatOptions } from "../goalTargetDateFormat";
import { ReverseContributionDialog } from "./ReverseContributionDialog";

interface ContributionHistoryListProps {
  goalId: string;
  items: GoalContribution[];
  formatCurrency: (amount: number) => string;
  /** Whether this member may take a contribution back now. */
  canReverse: boolean;
  /** A contribution from one of these came from a link; unlinking takes it back. */
  linkedTransactionIds: ReadonlySet<string>;
}

function formatDate(value: string) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString(undefined, goalTargetDateFormatOptions(value));
}

export function ContributionHistoryList({
  goalId, items, formatCurrency, canReverse, linkedTransactionIds,
}: ContributionHistoryListProps) {
  const [reversingId, setReversingId] = useState<string | null>(null);

  if (items.length === 0) {
    return <p className="text-sm text-muted-foreground">No contributions recorded.</p>;
  }

  const reversedIds = new Set(items.map((item) => item.correctsContributionId));
  const reversing = items.find((item) => item.id === reversingId);
  const describe = (item: GoalContribution) => `${formatCurrency(parseMoney(item.amount))} on ${formatDate(item.date)}`;

  return (
    <div className="grid gap-3">
      {items.map((item) => {
        const isCorrection = item.kind === "correction";
        const isReversed = reversedIds.has(item.id);
        const isLinked = !!item.transactionId && linkedTransactionIds.has(item.transactionId);
        const label = isCorrection ? "Correction" : isReversed ? "Reversed" : null;
        const notes = item.notes?.trim();
        return (
          <div key={item.id} className="flex items-center justify-between border rounded-lg px-3 py-2">
            <div>
              <div className="text-sm font-medium text-foreground">{formatDate(item.date)}</div>
              {label ? <div className="text-xs font-medium text-muted-foreground">{label}</div> : null}
              {notes ? <div className="text-xs text-muted-foreground">{notes}</div> : null}
            </div>
            <div className="flex items-center gap-3">
              <div className="text-sm font-semibold">{formatCurrency(parseMoney(item.amount))}</div>
              {canReverse && !isCorrection && !isReversed && !isLinked ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Reverse contribution of ${describe(item)}`}
                  onClick={() => setReversingId(item.id)}
                >
                  Reverse
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
      {reversing ? (
        <ReverseContributionDialog
          goalId={goalId}
          contributionId={reversing.id}
          description={describe(reversing)}
          onClose={() => setReversingId(null)}
        />
      ) : null}
    </div>
  );
}
