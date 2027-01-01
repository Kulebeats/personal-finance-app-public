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
import { isCurrencyCode } from "@shared/denomination";

function isGoalAmount(amount: unknown): amount is `${number}` {
  return typeof amount === "string" && /^-?\d+(?:\.\d{1,2})?$/.test(amount);
}

export function InvestmentGoalsList() {
  const { formatCurrency } = useFormat();
  const [showWizard, setShowWizard] = useState(false);

  const { data, isPending, isLoading, isFetching, fetchStatus, error, refetch } = useGoals({
    type: "investment",
    includeCompleted: true,
  });
  const waiting = isPending || isLoading;
  const paused = fetchStatus === "paused";
  const goals = Array.isArray(data) ? data : null;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <div className="min-w-0">
          <CardTitle>Your Investment Goals</CardTitle>
          <CardDescription>
            Track progress towards your financial objectives.
          </CardDescription>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => setShowWizard(true)}>
          <Plus aria-hidden="true" className="mr-2 h-4 w-4" /> New Goal
        </Button>
      </CardHeader>
      <CardContent>
        {error || (!waiting && goals === null) ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p>Unable to load investment goals</p>
            <Button type="button" size="sm" variant="outline" disabled={isFetching || paused} onClick={() => { void refetch(); }}>
              Try again
            </Button>
          </div>
        ) : waiting || goals === null ? (
          <p role="status" className="text-muted-foreground">
            {paused ? "Waiting for connection…" : "Loading goals..."}
          </p>
        ) : goals.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground">
            <p>No investment goals found.</p>
            <p className="text-sm">
              Create one to start tracking retirement, property, or education
              funds.
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {goals.map((goal) => {
              const target = isCurrencyCode(goal.currency) && isGoalAmount(goal.targetAmount) ? goal.targetAmount : null;
              const current = target !== null && goal.progressAvailability !== "unavailable" &&
                isGoalAmount(goal.currentAmount) ? goal.currentAmount : null;
              const percent = current !== null && target !== null
                ? Math.min(100, calculateMoneyProgressPercent(current, target))
                : null;

              return (
                <div key={goal.id} className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                    <h3 className="min-w-0 font-medium [overflow-wrap:anywhere]">{goal.name}</h3>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                        {current === null ? "—" : formatCurrency(current, goal.currency)} /{" "}
                        {target === null ? "—" : formatCurrency(target, goal.currency)}
                      </span>
                      {percent !== null && goal.status && <Badge
                        variant={
                          goal.status === "on_track" ? "default" : "secondary"
                        }
                      >
                        {goal.status.replace("_", " ")}
                      </Badge>}
                    </div>
                  </div>
                  {percent !== null && <Progress value={Math.max(0, percent)} className="h-2" />}
                  <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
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

      {(!waiting || showWizard) && <GoalCreationWizard
        open={showWizard}
        onClose={() => setShowWizard(false)}
        initialType="investment"
      />}
    </Card>
  );
}
