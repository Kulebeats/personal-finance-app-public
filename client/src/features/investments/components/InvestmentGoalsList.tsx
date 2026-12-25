import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { useGoals } from "@/hooks/useGoals";
import { useFormat } from "@/hooks/use-format";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { GoalCreationWizard } from "@/features/goals/components/GoalCreationWizard";
import { goalTargetDateFormatOptions } from "@/features/goals/goalTargetDateFormat";
import { calculateMoneyProgressPercent } from "@/lib/money";
import { parseMoney } from "@/lib/utils";

export function InvestmentGoalsList() {
  const { formatCurrency } = useFormat();
  const [showWizard, setShowWizard] = useState(false);

  const { data: investmentGoals = [], isLoading } = useGoals({ type: "investment", includeCompleted: true });

  if (isLoading) {
    return <div>Loading goals...</div>;
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle>Your Investment Goals</CardTitle>
          <CardDescription>
            Track progress towards your financial objectives.
          </CardDescription>
        </div>
        <Button size="sm" variant="outline" onClick={() => setShowWizard(true)}>
          <Plus className="w-4 h-4 mr-2" /> New Goal
        </Button>
      </CardHeader>
      <CardContent>
        {investmentGoals.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground">
            <p>No investment goals found.</p>
            <p className="text-sm">
              Create one to start tracking retirement, property, or education
              funds.
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {investmentGoals.map((goal) => {
              const showProgress = goal.progressAvailability !== "unavailable" &&
                goal.currentAmount !== null && goal.targetAmount !== null;
              const percent = showProgress
                ? Math.min(100, calculateMoneyProgressPercent(goal.currentAmount, goal.targetAmount))
                : null;

              return (
                <div key={goal.id} className="space-y-2">
                  <div className="flex justify-between items-center">
                    <h3 className="font-medium">{goal.name}</h3>
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-muted-foreground">
                        {showProgress ? formatCurrency(parseMoney(goal.currentAmount), goal.currency) : "—"} /{" "}
                        {goal.targetAmount === null ? "—" : formatCurrency(parseMoney(goal.targetAmount), goal.currency)}
                      </span>
                      {showProgress && goal.status && <Badge
                        variant={
                          goal.status === "on_track" ? "default" : "secondary"
                        }
                      >
                        {goal.status.replace("_", " ")}
                      </Badge>}
                    </div>
                  </div>
                  {percent !== null && <Progress value={percent} className="h-2" />}
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>{percent === null ? "Progress unavailable" : `${percent.toFixed(1)}% Funded`}</span>
                    {goal.targetDate && (
                      <span>
                        Target: {new Date(goal.targetDate).toLocaleDateString(
                          undefined,
                          goalTargetDateFormatOptions(goal.targetDate),
                        )}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      <GoalCreationWizard
        open={showWizard}
        onClose={() => setShowWizard(false)}
        initialType="investment"
      />
    </Card>
  );
}
