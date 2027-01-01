import { useState } from "react";
import { useCalculatePayoff, type PayoffScenario } from "@/hooks/useGoals";
import { parseMoney } from "@/lib/utils";

export type PayoffField = "monthlyPayment" | "oneTimePayment";
export type PayoffProblem = { field: PayoffField; message: string };

/**
 * A payoff plan for payments the member enters. It belongs to those payments and to the debt's
 * terms (undefined while they are being read), so it is withdrawn as soon as either changes.
 */
export function useCustomPayoff(goalId: string, terms: string | undefined) {
  const { data, isPending, mutate } = useCalculatePayoff(goalId);
  const [payments, setPayments] = useState<Record<PayoffField, string>>({ monthlyPayment: "", oneTimePayment: "" });
  const [problem, setProblem] = useState<PayoffProblem | null>(null);
  const [calculatedFor, setCalculatedFor] = useState<string>();
  const request = terms === undefined ? undefined : JSON.stringify([terms, payments]);
  const isCurrent = request !== undefined && request === calculatedFor;
  const plan: PayoffScenario | null = isCurrent && data ? data : null;

  const setPayment = (field: PayoffField, value: string) => {
    setProblem(null);
    setPayments((current) => ({ ...current, [field]: value }));
  };

  const calculate = () => {
    const monthlyPayment = parseMoney(payments.monthlyPayment);
    const oneTimePayment = payments.oneTimePayment ? parseMoney(payments.oneTimePayment) : undefined;
    if (!(monthlyPayment > 0)) {
      setProblem({ field: "monthlyPayment", message: "Enter a monthly payment above zero." });
      return;
    }
    if (oneTimePayment !== undefined && !(oneTimePayment >= 0)) {
      setProblem({ field: "oneTimePayment", message: "A one-time payment cannot be below zero." });
      return;
    }
    setProblem(null);
    setCalculatedFor(request);
    mutate({ monthlyPayment, oneTimePayment });
  };

  return { payments, setPayment, problem, isPending, plan, calculate };
}
