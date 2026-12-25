import { GoalActivityList } from "../GoalActivityItem";
import type { GoalDetailData } from "./useGoalDetailData";

export interface GoalActivityTabProps {
  activity: GoalDetailData["activity"];
  currency: string;
}

export function GoalActivityTab({ activity, currency }: GoalActivityTabProps) {
  return <GoalActivityList activities={activity} currency={currency} />;
}
