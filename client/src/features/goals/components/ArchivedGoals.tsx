import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { useGoals } from "@/hooks/useGoals";
import { GoalListItem } from "./GoalListItem";

const ARCHIVED_PARAMS = { includeArchived: true, includeCompleted: true };

function ArchivedGoalRows({ onGoalClick }: { onGoalClick: (id: string) => void }) {
  const { data, isPending, isError, refetch } = useGoals(ARCHIVED_PARAMS);
  if (isPending) return <p role="status" className="text-sm text-muted-foreground">Loading archived goals…</p>;
  if (isError) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-muted-foreground">Archived goals could not be loaded.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => { void refetch(); }}>Try again</Button>
      </div>
    );
  }
  const archived = data.filter((goal) => goal.isArchived);
  if (archived.length === 0) return <p className="text-sm text-muted-foreground">No archived goals.</p>;
  return (
    <div className="space-y-4">
      {archived.map((goal) => <GoalListItem key={goal.id} goal={goal} onClick={() => onGoalClick(goal.id)} />)}
    </div>
  );
}

/** Archived goals, read only when asked for; opening one offers Restore. */
export function ArchivedGoals({ onGoalClick }: { onGoalClick: (id: string) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const regionId = useId();
  return (
    <section className="mt-6 space-y-4" aria-label="Archived goals">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={isOpen}
        aria-controls={isOpen ? regionId : undefined}
        onClick={() => setIsOpen((open) => !open)}
      >
        {isOpen ? "Hide archived goals" : "Show archived goals"}
      </Button>
      {isOpen && <div id={regionId}><ArchivedGoalRows onGoalClick={onGoalClick} /></div>}
    </section>
  );
}
