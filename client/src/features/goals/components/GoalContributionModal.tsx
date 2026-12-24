import { useState, type ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAddContribution, type Goal } from "@/hooks/useGoals";
import { OverfundConfirm, wouldOverfund } from "./OverfundConfirm";

interface GoalContributionModalProps {
  goal: Goal;
  open: boolean;
  onClose: () => void;
  refreshNotice?: ReactNode;
  canSubmit: boolean;
}

export function GoalContributionModal({
  goal,
  open,
  onClose,
  refreshNotice,
  canSubmit,
}: GoalContributionModalProps) {
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmOverfund, setConfirmOverfund] = useState(false);
  const overfunds = wouldOverfund(goal, amount);

  const addContribution = useAddContribution();

  const handleSubmit = () => {
    if (!canSubmit || !amount) return;

    addContribution.mutate(
      {
        id: goal.id,
        data: {
          amount: { amount, currency: goal.currency || "ZMW" },
          date: date || undefined,
          notes: notes || undefined,
          confirmOverfund: overfunds && confirmOverfund ? true : undefined,
        },
      },
      {
        onSuccess: () => {
          setAmount("");
          setDate("");
          setNotes("");
          setConfirmOverfund(false);
          onClose();
        },
      }
    );
  };

  return (
    <Dialog open={open} onOpenChange={(val) => !val && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Add Contribution to {goal.name}</DialogTitle>
        </DialogHeader>

        {refreshNotice}
        <div className="grid gap-4 py-4">
          <div className="grid gap-2">
            <Label htmlFor="amount">Amount</Label>
            <Input
              id="amount"
              type="number"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="date">Date</Label>
            <Input
              id="date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="notes">Notes</Label>
            <Textarea
              id="notes"
              placeholder="Optional notes..."
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
          {overfunds ? (
            <OverfundConfirm goal={goal} checked={confirmOverfund} onCheckedChange={setConfirmOverfund} />
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={!canSubmit || !amount || (overfunds && !confirmOverfund) || addContribution.isPending}
          >
            {addContribution.isPending ? "Adding..." : "Add Contribution"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
