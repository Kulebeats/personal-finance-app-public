/**
 * Saves a budget's own rollover flag from the detail dialog (NEW-16).
 *
 * The flag is the only field sent, in one request. useUpdateBudget reports the
 * outcome to the user and refreshes the budget figures. This is its own
 * mutation, so it never replaces the amount editor's callbacks. It does not
 * wait for confirmed progress: the flag belongs to no month or amount, and a
 * budget that rollover keeps out of progress must still be able to turn it off.
 */
import { useUpdateBudget } from "@/hooks/useBudgets";

/** Resolves true once the flag was saved, false when it was not. */
export function useBudgetRolloverSave() {
  const updateBudget = useUpdateBudget();

  return async (budgetId: string, rolloverEnabled: boolean): Promise<boolean> => {
    try {
      await updateBudget.mutateAsync({ id: budgetId, data: { rolloverEnabled } });
      return true;
    } catch {
      return false; // useUpdateBudget has already shown the reason.
    }
  };
}
