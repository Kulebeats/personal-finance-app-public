import { useId } from "react";
import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import type { HouseholdRole } from "@shared/household-members";
import { useLeaveHousehold } from "@/hooks/use-household-membership";
import { useHouseholdActionConfirmation } from "@/hooks/household-action-online";

interface LeaveHouseholdButtonProps {
  currentUserRole: HouseholdRole | undefined;
}

/**
 * AH-05: lets any member except the owner leave. The owner must transfer
 * ownership first; the server refuses an owner's leave as well (NEW-12).
 */
export function LeaveHouseholdButton({ currentUserRole }: LeaveHouseholdButtonProps) {
  const leave = useLeaveHousehold();
  const confirmation = useHouseholdActionConfirmation(currentUserRole === "owner" ? null : currentUserRole ?? null);
  const offlineStatusId = useId();

  if (!currentUserRole) {
    return null;
  }
  if (currentUserRole === "owner") {
    return (
      <p className="text-sm text-muted-foreground">
        Transfer ownership to another member before you can leave this household.
      </p>
    );
  }

  return (
    <AlertDialog open={confirmation.open} onOpenChange={confirmation.setOpen}>
      <div className="flex flex-col items-end gap-2">
        <AlertDialogTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            disabled={!confirmation.online || leave.isPending}
            aria-describedby={confirmation.online ? undefined : offlineStatusId}
            className="text-destructive"
          >
            <LogOut className="w-4 h-4 mr-2" aria-hidden="true" />
            Leave household
          </Button>
        </AlertDialogTrigger>
        {!confirmation.online && (
          <p id={offlineStatusId} role="status" className="text-xs text-muted-foreground">
            You’re offline. Reconnect to leave this household.
          </p>
        )}
      </div>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave this household?</AlertDialogTitle>
          <AlertDialogDescription>
            You will lose access to this household's shared finances straight
            away. To come back, ask the owner or an admin to invite you again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={!confirmation.online || leave.isPending}
            onClick={(event) => {
              if (leave.isPending || !confirmation.claim()) {
                event.preventDefault();
                return;
              }
              leave.mutate();
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            Leave
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
