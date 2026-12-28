import { useId } from "react";
import { Crown } from "lucide-react";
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
import { useTransferOwnership } from "@/hooks/use-household-membership";
import { useHouseholdActionConfirmation } from "@/hooks/household-action-online";

interface TransferOwnershipActionProps {
  memberUserId: string;
  memberName: string;
}

/**
 * Owner-only control on another member's row (AH-05): hands the household to
 * that member after a confirmation. The server demotes the current owner to
 * admin in the same transaction (NEW-12).
 */
export function TransferOwnershipAction({ memberUserId, memberName }: TransferOwnershipActionProps) {
  const transfer = useTransferOwnership();
  const confirmation = useHouseholdActionConfirmation(memberUserId);
  const offlineStatusId = useId();

  return (
    <AlertDialog open={confirmation.open} onOpenChange={confirmation.setOpen}>
      <div className="flex flex-col items-center">
        <AlertDialogTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            disabled={!confirmation.online || transfer.isPending}
            aria-label={`Make ${memberName} the owner`}
            aria-describedby={confirmation.online ? undefined : offlineStatusId}
          >
            <Crown className="w-4 h-4" aria-hidden="true" />
          </Button>
        </AlertDialogTrigger>
        {!confirmation.online && (
          <p id={offlineStatusId} role="status" className="text-xs text-muted-foreground">
            Offline<span className="sr-only">. Reconnect to transfer ownership.</span>
          </p>
        )}
      </div>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Transfer ownership?</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-semibold">{memberName}</span> becomes the
            household owner and you become an admin. Only the new owner can
            transfer it back.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={!confirmation.online || transfer.isPending}
            onClick={(event) => {
              if (transfer.isPending || !confirmation.claim()) {
                event.preventDefault();
                return;
              }
              transfer.mutate(memberUserId, { onSettled: () => confirmation.setOpen(false) });
            }}
          >
            Transfer ownership
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
