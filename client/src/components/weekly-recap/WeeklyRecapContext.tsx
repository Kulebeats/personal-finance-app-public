import { formatDateParam } from "@/lib/dates";
import React, { createContext, useContext, useState, useEffect } from "react";
import {
  useWeeklyRecapData,
  WeeklyRecapData,
} from "./hooks/useWeeklyRecapData";
import { useWeeklyRecapFeedback } from "./hooks/useWeeklyRecapData";
import type { WeeklyRecapStep, WeeklyRecapFeedbackStep } from "@shared/weekly-recap";
import { useSettings } from "@/contexts/SettingsContext";

// Re-export the step type with the local name for backward compatibility
export type RecapStep = WeeklyRecapStep;

interface WeeklyRecapContextType {
  data: WeeklyRecapData | undefined;
  isLoading: boolean;
  isChecking: boolean;
  /** When the recap was last confirmed by the server (its fetch time); 0 before the first. */
  confirmedAt: number;
  error: Error | null;
  retry: () => void;
  currentStep: RecapStep;
  stepIndex: number;
  totalSteps: number;
  nextStep: () => void;
  prevStep: () => void;
  submitStepFeedback: (feedback: "positive" | "negative") => void;
  close: () => void;
}

const WeeklyRecapContext = createContext<WeeklyRecapContextType | undefined>(
  undefined
);

const STEPS: RecapStep[] = [
  "welcome",
  "net-worth",
  "spending",
  "recurring",
  "goals",
  "wrap-up",
];

export function WeeklyRecapProvider({
  children,
  onClose,
}: {
  children: React.ReactNode;
  onClose: () => void;
}) {
  const { data, dataUpdatedAt, isLoading, isChecking, error, refetch } = useWeeklyRecapData();
  const { mutate: submitFeedback } = useWeeklyRecapFeedback();

  const [selectedStep, setSelectedStep] = useState<RecapStep>("welcome");

  // OPS-007: a section the user excluded in recap settings is not shown.
  const steps = STEPS.filter(step =>
    (step !== "goals" || data?.sections?.goals !== false) &&
    (step !== "recurring" || data?.sections?.recurring !== false));
  // C3-30: a fresh opt-out of the step being viewed moves on to the next
  // allowed step instead of rendering the excluded section.
  const currentStep = steps.includes(selectedStep) ? selectedStep
    : STEPS.slice(STEPS.indexOf(selectedStep) + 1).find(step => steps.includes(step)) ?? "wrap-up";
  if (currentStep !== selectedStep) setSelectedStep(currentStep);
  const stepIndex = Math.max(0, steps.indexOf(currentStep));
  const totalSteps = steps.length;

  const nextStep = () => {
    if (stepIndex < totalSteps - 1) {
      setSelectedStep(steps[stepIndex + 1]);
    } else {
      onClose();
    }
  };

  const prevStep = () => {
    if (stepIndex > 0) {
      setSelectedStep(steps[stepIndex - 1]);
    }
  };

  const settings = useSettings();

  const submitStepFeedback = (feedback: "positive" | "negative") => {
    // Calculate current week dates as fallback, respecting user's first day of week
    const now = new Date();
    const dayOfWeek = now.getDay(); // 0 = Sunday, 1 = Monday, etc.

    // Convert user's firstDayOfWeek setting to day number (0-6)
    const firstDayMap: Record<string, number> = {
      "Sunday": 0,
      "Monday": 1,
      "Tuesday": 2,
      "Wednesday": 3,
      "Thursday": 4,
      "Friday": 5,
      "Saturday": 6,
    };
    const userFirstDay = firstDayMap[settings.firstDayOfWeek] ?? 0;

    // Calculate offset to get to the start of the week
    let offset = dayOfWeek - userFirstDay;
    if (offset < 0) offset += 7;

    const weekStartDate = new Date(now);
    weekStartDate.setDate(now.getDate() - offset);
    weekStartDate.setHours(0, 0, 0, 0);

    const weekEndDate = new Date(weekStartDate);
    weekEndDate.setDate(weekStartDate.getDate() + 6);

    // Local calendar date; toISOString() would give the previous day east of UTC.
    const formatDate = (d: Date) => formatDateParam(d);

    const weekStart = data?.weekStart ?? formatDate(weekStartDate);
    const weekEnd = data?.weekEnd ?? formatDate(weekEndDate);

    // The server accepts both "wrap-up" and "overall" for the final step
    // Since WeeklyRecapFeedbackStep includes both values, we can pass directly
    // Note: "welcome" step doesn't need feedback, but we'll still send it
    const step = currentStep as WeeklyRecapFeedbackStep;
    submitFeedback({ step, feedback, weekStart, weekEnd });
  };

  return (
    <WeeklyRecapContext.Provider
      value={{
        data,
        isLoading,
        isChecking,
        confirmedAt: dataUpdatedAt,
        error,
        retry: () => { void refetch(); },
        currentStep,
        stepIndex,
        totalSteps,
        nextStep,
        prevStep,
        submitStepFeedback,
        close: onClose,
      }}
    >
      {children}
    </WeeklyRecapContext.Provider>
  );
}

export function useWeeklyRecap() {
  const context = useContext(WeeklyRecapContext);
  if (context === undefined) {
    throw new Error("useWeeklyRecap must be used within a WeeklyRecapProvider");
  }
  return context;
}
