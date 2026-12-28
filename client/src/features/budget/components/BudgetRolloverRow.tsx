/**
 * The budget detail dialog's rollover switch (NEW-16).
 *
 * Shows the budget's stored flag, sends each change once and returns to the
 * previous value when the save fails.
 */
import { useEffect, useId, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { BudgetCategory } from "../types";

interface BudgetRolloverRowProps {
  item: BudgetCategory;
  /** The household rollover setting; undefined while it is not known. */
  isHouseholdRolloverOn?: boolean;
  /** Resolves true once the flag was saved, false when it was not. */
  onSave?: (budgetId: string, enabled: boolean) => Promise<boolean>;
}

function missingBudgetNote(coverage: BudgetCategory["coverage"]): string {
  if (coverage === "group") return "This category is included in its group's budget.";
  if (coverage === "unavailable") return "This budget is unavailable, so its rollover cannot be changed here.";
  return "Set a budget for this category first.";
}

export function BudgetRolloverRow({ item, isHouseholdRolloverOn, onSave }: BudgetRolloverRowProps) {
  const id = useId();
  const { rolloverBudgetId: budgetId, rolloverWithheldReason } = item;
  const stored = item.rolloverEnabled ?? false;
  // The member's choice, shown until the refreshed budget carries it.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  useEffect(() => { setChosen(null); }, [stored]);

  const save = async (next: boolean) => {
    if (!budgetId || !onSave || isSaving) return;
    const previous = chosen;
    setChosen(next);
    setIsSaving(true);
    const isSaved = await onSave(budgetId, next);
    if (!isSaved) setChosen(previous);
    setIsSaving(false);
  };

  return (
    <div className="flex items-center justify-between gap-3 py-3 border-b border-border/50">
      <div className="flex items-center gap-3">
        <div className="w-8 h-8 shrink-0 rounded-full bg-blue-50 dark:bg-blue-950/50 flex items-center justify-center text-blue-600 dark:text-blue-400">
          <RotateCcw className="w-4 h-4" />
        </div>
        <div>
          <label htmlFor={id} className="font-medium text-sm">
            Rollover unused budget
          </label>
          <div id={`${id}-help`} className="text-xs text-muted-foreground">
            {isHouseholdRolloverOn === true && (
              <p>When this budget rolls over, money left over adds to next month's budget and overspending reduces it.</p>
            )}
            {rolloverWithheldReason && <p>{rolloverWithheldReason}</p>}
            {!budgetId && <p>{missingBudgetNote(item.coverage)}</p>}
            {isHouseholdRolloverOn === undefined && (
              <p role="status">Household rollover status is unavailable.</p>
            )}
            {isHouseholdRolloverOn === false && (
              <p>
                Rollover is off for your household, so nothing carries over yet. An owner or admin
                must also turn on "Roll over unspent budget" in Household Settings.
              </p>
            )}
          </div>
        </div>
      </div>
      <Switch
        id={id}
        checked={chosen ?? stored}
        disabled={!budgetId || !onSave || isSaving}
        onCheckedChange={(next) => { void save(next); }}
        aria-describedby={`${id}-help`}
      />
    </div>
  );
}
