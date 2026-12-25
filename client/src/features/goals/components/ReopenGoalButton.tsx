import { Button } from "@/components/ui/button";
import { useReopenGoal } from "../hooks/useGoalCorrections";

/** Undoes "Mark complete" on a goal that is still below its target. */
export function ReopenGoalButton({ goalId }: { goalId: string }) {
  const reopenGoal = useReopenGoal();
  return (
    <Button size="sm" variant="secondary" onClick={() => reopenGoal.mutate(goalId)} disabled={reopenGoal.isPending}>
      Reopen goal
    </Button>
  );
}
