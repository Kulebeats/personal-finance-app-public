/**
 * Budgets the server could not report for a month (C3-10).
 *
 * `GET /budgets/progress` lists, in `meta.unavailableBudgets`, any budget
 * whose limit is held in a currency other than the household's, or whose
 * rollover needs an earlier limit that cannot be proved (NEW-16). Those
 * budgets are not in the progress rows, so their category looks unbudgeted.
 * The progress hook stores the list here; the budget page reads it so it
 * never creates a second budget over one it cannot show.
 */
import { useQuery, type QueryClient } from "@tanstack/react-query";

export type BudgetDirection = "income" | "expense";

export interface UnavailableBudget {
  id: string;
  name: string;
  categoryId: string | null;
  categoryGroupId: string | null;
  currency: string;
  budgetDirection?: BudgetDirection;
  reason: { code: string; message: string };
  /** The budget's own flag, sent only with BUDGET_ROLLOVER_HISTORY_UNAVAILABLE. */
  rolloverEnabled?: boolean;
}

/** Rollover is why the budget is set aside; turning it off can bring the budget back. */
export const BUDGET_ROLLOVER_HISTORY_UNAVAILABLE = "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE";

const EMPTY: UnavailableBudget[] = [];

export const unavailableBudgetsKey = (year: number, month: number, recognitionDay?: string) =>
  ["budgets", "progress-unavailable", year, month, ...(recognitionDay === undefined ? [] : [recognitionDay])] as const;

/** Only the flex bucket has neither a category nor a group target in progress. */
export function isUnavailableFlexBudget(row: UnavailableBudget): boolean {
  return row.categoryId === null && row.categoryGroupId === null;
}

function isUnavailableBudget(value: unknown): value is UnavailableBudget {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  const reason = row.reason as Record<string, unknown> | null | undefined;
  return typeof row.id === "string" && typeof row.name === "string" && typeof row.currency === "string"
    && typeof reason?.code === "string" && typeof reason?.message === "string";
}

/** Called with the progress response's `meta`; anything malformed is dropped. */
export function storeUnavailableBudgets(queryClient: QueryClient, year: number, month: number, meta: unknown, recognitionDay?: string): void {
  const rows = (meta as { unavailableBudgets?: unknown } | null | undefined)?.unavailableBudgets;
  const list = Array.isArray(rows) ? rows.filter(isUnavailableBudget) : EMPTY;
  queryClient.setQueryData(unavailableBudgetsKey(year, month, recognitionDay), list);
}

/** Read-only: filled by the progress query, never fetched on its own. */
export function useUnavailableBudgets(year: number, month: number, recognitionDay?: string): UnavailableBudget[] {
  const { data } = useQuery(unavailableBudgetsOptions(year, month, recognitionDay));
  return data ?? EMPTY;
}

export function unavailableBudgetsOptions(year: number, month: number, recognitionDay?: string) {
  return {
    queryKey: unavailableBudgetsKey(year, month, recognitionDay),
    queryFn: async () => EMPTY,
    enabled: false,
  };
}

/** The unavailable budget that covers a category or group, if any. */
export function unavailableBudgetFor(
  unavailable: ReadonlyArray<UnavailableBudget>,
  target: { categoryId?: string | null; categoryGroupId?: string | null },
): UnavailableBudget | undefined {
  return unavailable.find((row) =>
    (target.categoryId != null && row.categoryId === target.categoryId)
    || (target.categoryGroupId != null && row.categoryGroupId === target.categoryGroupId));
}
