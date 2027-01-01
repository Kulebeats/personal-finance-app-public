/**
 * One contribution as entered, from its first send to a known outcome. A retry under the same key
 * resends exactly what was sent first (#245), whatever has been refetched since.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { HouseholdActionOfflineError } from "@/hooks/household-action-online";
import { useToast } from "@/hooks/use-toast";
import type { Category } from "@/hooks/useCategories";
import type { Goal } from "@/hooks/useGoals";
import type { Account } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { afterContributionFailure, type SentContribution } from "../components/contributionRequest";
import { isOverfundRefusal, useContributeFromAccount } from "./useContributeFromAccount";

/** A contribution as sent, with what the form showed. */
export interface ContributionAttempt extends SentContribution {
  goal: Goal;
  account: Account;
  budgetCategory: Category | null;
  /** The form, or the server's refusal, asks for a yes to go past the goal's target. */
  asksOverfund: boolean;
}

/** `draftKey` names the form as it stands; it changes with every edit and every opening. */
export function useContributionAttempt(goalId: string, draftKey: string) {
  const { toast } = useToast();
  const contribute = useContributeFromAccount(goalId);
  const [sent, setSent] = useState<ContributionAttempt | null>(null);
  const currentDraft = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentDraft.current = draftKey;
    return () => { currentDraft.current = null; };
  }, [draftKey]);
  /** False once the form was edited, reopened or taken off the page: an answer to an earlier send must not touch it. */
  const isCurrentDraft = (key: string) => currentDraft.current === key;

  const send = async (attempt: ContributionAttempt, confirmOverfund: true | undefined) => {
    const { key, request, goal } = attempt;
    const keep = (next: ContributionAttempt | null) => setSent((latest) => (latest?.key === key ? next : latest));
    const isResend = sent?.key === key;
    setSent(attempt);
    try {
      await contribute.mutateAsync({ ...request, confirmOverfund });
      toast({ title: "Contribution added", description: `Added ${request.amount.amount} ${request.amount.currency} to ${goal.name}.` });
      return "recorded";
    } catch (error) {
      if (error instanceof HouseholdActionOfflineError) {
        // This send never left; an earlier one of the same contribution may still have.
        keep(isResend ? attempt : null);
        toast({ title: "Contribution not sent", description: "You're offline. Reconnect, then try again.", variant: "destructive" });
        return "failed";
      }
      const asksOverfund = isOverfundRefusal(error);
      const kept = afterContributionFailure(attempt, error);
      keep(kept && asksOverfund ? { ...kept, asksOverfund } : kept);
      if (kept?.isUnanswered) {
        toast({
          title: "Contribution not confirmed",
          description: isCurrentDraft(key)
            ? "It may have been recorded. Choose Transfer again without changing anything, or check the goal's history before entering a new one."
            : "It may have been recorded. Check the goal's history before entering it again.",
          variant: "destructive",
        });
      } else {
        toast({ title: "Contribution not recorded", description: userErrorMessage(error, "Please try again."), variant: "destructive" });
      }
      return asksOverfund ? "asksOverfund" : "failed";
    }
  };

  return {
    /** Sent, and not known to have been refused: until the form is edited, only this goes again. */
    retry: sent?.key === draftKey ? sent : null,
    isPending: contribute.isPending,
    isCurrentDraft,
    send,
  };
}
