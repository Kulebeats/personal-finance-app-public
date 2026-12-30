/**
 * BudgetWalkthrough Component
 *
 * Step-by-step onboarding walkthrough for budget setup. A real dialog
 * (BudgetDialogShell), so Escape leaves it.
 */

import { useState } from "react";
import { cn } from "@/lib/utils";
import { BudgetDialogShell } from "./BudgetDialogShell";

interface WalkthroughStep {
  title: string;
  description: string;
  target: string;
}

const steps: WalkthroughStep[] = [
  {
    title: "Welcome to Budgeting",
    description:
      "Let's set up your budget plan. We'll guide you through Income, Expenses, Savings, and Debts to make sure all your money is accounted for.",
    target: "body",
  },
  {
    title: "Income",
    description:
      "Start by reviewing your income sources. This sets the baseline for how much you have available to budget.",
    target: "Income",
  },
  {
    title: "Fixed Expenses",
    description:
      "These are your committed costs like Rent, Bills, and Subscriptions. They usually stay the same each month.",
    target: "Expenses",
  },
  {
    title: "Flexible Expenses",
    description:
      "These are variable costs like Dining Out, Shopping, and Entertainment. You can use Flex Mode to budget for these as a whole group!",
    target: "Expenses",
  },
  {
    title: "Savings & Goals",
    description:
      "Pay yourself first! Allocate money towards your future goals and emergency funds.",
    target: "Savings",
  },
  {
    title: "Summary",
    description:
      "Keep an eye on your 'Left to Budget' amount. The goal is to give all your money a job until this number is zero.",
    target: "Summary",
  },
];

interface BudgetWalkthroughProps {
  onClose: () => void;
}

export function BudgetWalkthrough({ onClose }: BudgetWalkthroughProps) {
  const [step, setStep] = useState(0);
  const currentStep = steps[step];

  const handleNext = () => {
    if (step < steps.length - 1) {
      setStep(step + 1);
    } else {
      onClose();
    }
  };

  return (
    <BudgetDialogShell
      isOpen
      onClose={onClose}
      title={currentStep.title}
      description={`Step ${step + 1} of ${steps.length} of the budget walkthrough.`}
      className="max-w-md"
      footer={
        <button
          type="button"
          onClick={handleNext}
          className="px-6 py-2 max-md:min-h-11 bg-orange-500 text-white font-bold rounded-md hover:bg-orange-600 transition-colors shadow-sm"
        >
          {step === steps.length - 1 ? "Finish Setup" : "Next Step"}
        </button>
      }
    >
      <div className="space-y-4 p-6" aria-live="polite">
        <span className="text-xs font-bold uppercase tracking-widest text-primary">
          Step {step + 1} of {steps.length}
        </span>
        <p className="text-muted-foreground leading-relaxed">{currentStep.description}</p>
        <div className="flex gap-1" aria-hidden="true">
          {steps.map((_, i) => (
            <div
              key={i}
              className={cn(
                "w-2 h-2 rounded-full transition-colors",
                i === step ? "bg-primary" : "bg-muted",
              )}
            />
          ))}
        </div>
      </div>
    </BudgetDialogShell>
  );
}
