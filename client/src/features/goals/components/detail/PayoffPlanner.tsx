import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ScenarioKey } from "../GoalDetailTypes";
import { GoalProgressChart } from "../GoalProgressChart";
import { GoalProgressHidden } from "../GoalProgressHidden";
import { GoalDependentRead } from "./GoalDependentRead";
import type { PayoffField } from "./useCustomPayoff";
import type { PayoffPlans } from "./usePayoffPlans";

const SCENARIOS: Record<ScenarioKey, { label: string; description: string }> = {
  minimum: { label: "Minimum", description: "Minimum payment only" },
  current: { label: "Current", description: "Your current monthly payment" },
  accelerated: { label: "Accelerated", description: "1.5x minimum payment" },
  aggressive: { label: "Aggressive", description: "2x minimum payment" },
  custom: { label: "Custom", description: "Custom payment scenario" },
};
const PROBLEM_ID = "custom-payoff-problem";

/** Payoff plans for one debt: the server's four scenarios, and one for payments the member enters. */
export function PayoffPlanner({ plans, formatCurrency }: {
  plans: PayoffPlans;
  formatCurrency: (amount: number) => string;
}) {
  const { read, isWithheld, scenarioKey, availableScenarioKeys, chooseScenario, scenario, custom } = plans;
  const paymentInput = (field: PayoffField) => ({
    type: "number",
    inputMode: "decimal" as const,
    value: custom.payments[field],
    onChange: (event: { target: { value: string } }) => custom.setPayment(field, event.target.value),
    ...(custom.problem?.field === field ? { "aria-invalid": true, "aria-describedby": PROBLEM_ID } : {}),
  });

  return (
    <div className="border rounded-lg p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-sm font-medium">Payoff scenarios</div>
          {!isWithheld && (
            <div className="text-xs text-muted-foreground">{SCENARIOS[scenarioKey].description}</div>
          )}
        </div>
        {!isWithheld && (
          <Select
            value={scenarioKey}
            onValueChange={(value) => chooseScenario(value as ScenarioKey)}
            disabled={!read.canShowRows}
          >
            <SelectTrigger aria-label="Payoff scenario" className="w-[180px]">
              <SelectValue placeholder="Select scenario" />
            </SelectTrigger>
            <SelectContent>
              {availableScenarioKeys.map((key) => (
                <SelectItem key={key} value={key}>{SCENARIOS[key].label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {isWithheld ? <GoalProgressHidden /> : (
        <GoalDependentRead label="payoff scenarios" read={read}>
          <GoalProgressChart scenarioData={scenario} scenarioKey={scenarioKey} formatCurrency={formatCurrency} />

          <div className="border-t pt-3 space-y-2">
            <div className="text-sm font-medium">Custom payoff</div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="custom-monthly">Monthly payment</Label>
                <Input id="custom-monthly" {...paymentInput("monthlyPayment")} />
              </div>
              <div>
                <Label htmlFor="custom-onetime">One-time payment</Label>
                <Input id="custom-onetime" {...paymentInput("oneTimePayment")} />
              </div>
            </div>
            {custom.problem ? (
              <p id={PROBLEM_ID} role="alert" className="text-xs text-destructive">{custom.problem.message}</p>
            ) : null}
            <Button size="sm" onClick={custom.calculate} disabled={custom.isPending}>Calculate</Button>
            {custom.plan ? (
              <div className="text-xs text-muted-foreground">
                Payoff date: {custom.plan.payoffDate ?? "N/A"} |{" "}
                Interest: {custom.plan.payoffDate ? formatCurrency(custom.plan.totalInterest) : "N/A"}
              </div>
            ) : null}
          </div>
        </GoalDependentRead>
      )}
    </div>
  );
}
