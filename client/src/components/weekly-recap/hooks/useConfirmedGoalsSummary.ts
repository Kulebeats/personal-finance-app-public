import { useEffect, useState } from "react";
import { useGoalsSummary } from "@/hooks/useGoals";

/**
 * C3-30: the Goals step stays mounted while the recap re-checks access, so its
 * mount-time fetch of /goals/summary runs only once. This fetches the summary
 * again each time the server confirms the recap (`confirmedAt`, the recap
 * query's fetch time, moves on) and reports `isFresh` only once that fetch has
 * settled, so the step never shows a summary cached from before the latest
 * confirmation. A failed fetch settles too; the query's own `isError` then
 * carries it to the step.
 */
export function useConfirmedGoalsSummary(withheld: boolean, confirmedAt: number) {
  const query = useGoalsSummary();
  const { refetch } = query;
  const [freshFor, setFreshFor] = useState<number | null>(null);

  useEffect(() => {
    if (withheld) return undefined;
    let isCurrent = true;
    const settle = () => { if (isCurrent) setFreshFor(confirmedAt); };
    void refetch().then(settle, settle);
    return () => { isCurrent = false; };
  }, [withheld, confirmedAt, refetch]);

  return { ...query, isFresh: !withheld && freshFor === confirmedAt };
}
