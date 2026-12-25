/**
 * BudgetRow Component
 *
 * Displays a single budget category row with progress indicator.
 */

import { useLayoutEffect, useRef } from "react";
import { cn, parseMoney } from "@/lib/utils";
import { useBudgetMoneyDisplay } from "../budgetMoneyDisplay";
import { carriedLabel } from "../budgetLimits";
import type { BudgetCategory, SelectedItem } from "../types";

interface BudgetRowProps {
  item: BudgetCategory;
  isIncome?: boolean;
  onUpdate: (
    id: string,
    field: keyof BudgetCategory,
    value: BudgetCategory[keyof BudgetCategory]
  ) => void;
  onSelect?: (item: SelectedItem) => void;
  onMoveMoney?: (item: BudgetCategory) => void;
  groupId?: string;
  groupName?: string;
  isBudgetEditable?: boolean;
  onCommitBudget?: (id: string, value: number) => void;
}

export function BudgetRow({
  item,
  isIncome = false,
  onUpdate,
  onSelect,
  onMoveMoney,
  groupId,
  groupName,
  isBudgetEditable = true,
  onCommitBudget,
}: BudgetRowProps) {
  // Money carried over is available to spend, so the bar measures against it too.
  const available = item.actual !== null && item.remaining !== null ? item.actual + item.remaining : 0;
  const utilization = item.actual !== null && available > 0 ? (item.actual / available) * 100 : 0;
  const { formatCurrency, prefix } = useBudgetMoneyDisplay(item.currency);
  const limitLabel = item.coverage === "group" ? "Included in group" : item.coverage === "unavailable" ? "Unavailable" : "Unbudgeted";
  const carriedNote = item.remaining === null ? null : carriedLabel(item.carried, formatCurrency);
  const actualLabel = item.actual === null ? "Unavailable" : formatCurrency(item.actual);
  // Clearing the input does not clear the budget on the server, so leaving
  // an empty input restores the value it had when editing began.
  const budgetBeforeEdit = useRef<number | null>(item.budget);
  const isLimitDirty = useRef(false);
  // A new month or a cancelled edit drops the draft while the input can keep focus.
  useLayoutEffect(() => {
    if (item.budgetDraft === undefined) isLimitDirty.current = false;
  }, [item.budgetDraft]);
  const commitLimit = (raw: string) => {
    if (!isLimitDirty.current || !onCommitBudget || raw.trim() === "") return;
    isLimitDirty.current = false;
    const value = parseMoney(raw);
    if (Number.isFinite(value) && value !== budgetBeforeEdit.current) onCommitBudget(item.id, value);
  };

  // Progress bar width calculation - cap at 100%
  const progressWidth = Math.min(100, Math.max(0, utilization));

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${item.name} budget category, ${item.budget === null ? limitLabel.toLowerCase() : `${formatCurrency(item.budget)} budgeted`}, ${item.actual === null ? "spending unavailable" : `${actualLabel} spent`}, ${carriedNote ? `${carriedNote.toLowerCase()}, ` : ""}${item.remaining === null ? limitLabel.toLowerCase() : `${formatCurrency(item.remaining)} remaining`}`}
      className="grid grid-cols-12 gap-4 py-3 px-4 border-b border-border/30 hover:bg-muted/20 items-center group text-sm relative cursor-pointer"
      onClick={() =>
        onSelect &&
        onSelect({
          groupId: groupId || "",
          itemId: item.id,
          item,
          groupName: groupName || "",
        })
      }
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && onSelect) {
          e.preventDefault();
          onSelect({
            groupId: groupId || "",
            itemId: item.id,
            item,
            groupName: groupName || "",
          });
        }
      }}
    >
      {/* Progress Line Indicator */}
      <div
        className="absolute bottom-0 left-0 h-[2px] bg-emerald-500 transition-all duration-500"
        style={{
          width: `${isIncome ? progressWidth : utilization}%`,
          opacity: utilization > 0 ? 1 : 0,
        }}
      />

      {/* Category Name Column */}
      <div className="col-span-5 flex items-center gap-3 pl-2">
        <div className="w-6 h-6 rounded-full bg-muted/50 flex items-center justify-center text-muted-foreground group-hover:bg-background dark:group-hover:bg-muted group-hover:shadow-sm transition-all">
          <item.icon className="w-3.5 h-3.5" aria-hidden="true" />
        </div>
        <div className="flex-1">
          <input
            type="text"
            value={item.name}
            onChange={(e) => {
              e.stopPropagation();
              onUpdate(item.id, "name", e.target.value);
            }}
            aria-label={`Category name: ${item.name}`}
            className="font-medium text-foreground bg-transparent border-none p-0 focus:ring-0 w-full hover:bg-muted/50 rounded px-1 transition-colors"
          />
        </div>
      </div>

      {/* Budget Column */}
      <div
        className="col-span-3 text-right pr-4"
        onClick={(e) => e.stopPropagation()}
      >
        {isBudgetEditable && item.coverage === undefined ? (
          <div className="relative inline-block group/input w-28">
            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground/50 text-xs pointer-events-none">
              {prefix}
            </span>
            <input
              type="text"
              value={item.budget ?? ""}
              placeholder="Unbudgeted"
              onChange={(e) => {
                if (!isLimitDirty.current) budgetBeforeEdit.current = item.budget;
                isLimitDirty.current = true;
                const val = e.target.value.trim() === "" ? null : parseMoney(e.target.value);
                onUpdate(item.id, "budget", val);
              }}
              onBlur={(event) => {
                if (isLimitDirty.current && event.currentTarget.value.trim() === "") {
                  isLimitDirty.current = false;
                  onUpdate(item.id, "budget", budgetBeforeEdit.current);
                  return;
                }
                commitLimit(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                commitLimit(event.currentTarget.value);
              }}
              aria-label={`Budget amount for ${item.name}`}
              className="w-full text-right py-1 px-2 max-md:min-h-11 rounded-md border border-border/60 bg-background dark:bg-card focus:border-primary focus:ring-1 focus:ring-primary outline-none text-sm font-medium transition-all shadow-sm hover:border-border"
            />
          </div>
        ) : (
          <div className="text-sm text-muted-foreground">-</div>
        )}
      </div>

      {/* Actual Column */}
      <div data-testid="budget-actual" className="col-span-2 text-right pr-8 font-medium text-foreground">
        {item.coverage === "group" && item.actual === null ? "See group total" : actualLabel}
      </div>

      {/* Remaining Column */}
      <div className="col-span-2 flex flex-col items-end gap-1">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (onMoveMoney) {
              onMoveMoney(item);
            }
          }}
          disabled={!onMoveMoney || item.remaining === null}
          aria-label={item.remaining === null ? `${item.name} is ${limitLabel.toLowerCase()}` : `Move money for ${item.name}, ${formatCurrency(item.remaining)} ${item.remaining > 0 ? 'remaining' : item.remaining < 0 ? 'over budget' : 'at budget'}`}
          className={cn(
            "inline-flex items-center justify-center py-1 px-3 rounded-full text-xs font-bold min-w-[60px]",
            item.remaining !== null && item.remaining > 0
              ? "bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300"
              : item.remaining !== null && item.remaining < 0
              ? "bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-300"
              : "bg-muted text-muted-foreground",
            onMoveMoney ? "hover:opacity-90" : "cursor-default"
          )}
        >
          {item.remaining === null ? limitLabel : formatCurrency(item.remaining)}
        </button>
        {carriedNote && <span className="text-xs text-right text-muted-foreground">{carriedNote}</span>}
      </div>
    </div>
  );
}
