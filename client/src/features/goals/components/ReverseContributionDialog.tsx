import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useReverseContribution } from "../hooks/useGoalCorrections";

const REASON_MAX_LENGTH = 500;

interface ReverseContributionDialogProps {
  goalId: string;
  contributionId: string;
  /** The contribution's amount and date, as the list shows them. */
  description: string;
  onClose: () => void;
}

export function ReverseContributionDialog({
  goalId, contributionId, description, onClose,
}: ReverseContributionDialogProps) {
  const [reason, setReason] = useState("");
  const reverse = useReverseContribution(goalId);

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !reverse.isPending) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Reverse this contribution?</AlertDialogTitle>
          <AlertDialogDescription>
            This takes {description} back out of the goal's progress. The original stays in the history,
            next to a correction. It does not move money between accounts.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="reverse-reason">Reason (optional)</Label>
          <Input
            id="reverse-reason"
            maxLength={REASON_MAX_LENGTH}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={reverse.isPending}>Cancel</AlertDialogCancel>
          <Button
            type="button"
            disabled={reverse.isPending}
            onClick={() => reverse.mutate({ contributionId, reason: reason.trim() || undefined }, { onSuccess: onClose })}
          >
            {reverse.isPending ? "Reversing..." : "Reverse contribution"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
