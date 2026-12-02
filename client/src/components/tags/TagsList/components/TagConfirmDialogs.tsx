/**
 * TagsList confirmation dialogs: delete (destructive) and archive (FUNC-002).
 * Presentational; TagsList owns the selected tag and the mutations.
 */

import { Archive, Loader2, Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { Tag } from "@/lib/api";

interface TagConfirmDialogProps {
  tag: Tag | null;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteTagDialog({ tag, isPending, onClose, onConfirm }: TagConfirmDialogProps) {
  return (
    <AlertDialog
      open={!!tag}
      onOpenChange={(open) => !open && onClose()}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete tag?</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to delete "{tag?.name}"? This will
            remove the tag from all transactions. This action cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {isPending ? (
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
            ) : (
              <Trash2 className="h-4 w-4 mr-2" />
            )}
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ArchiveTagDialog({ tag, isPending, onClose, onConfirm }: TagConfirmDialogProps) {
  return (
    <AlertDialog
      open={!!tag}
      onOpenChange={(open) => !open && onClose()}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Archive tag?</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to archive "{tag?.name}"? The tag
            will be removed from your active list but transaction history will
            be preserved.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            {isPending ? (
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
            ) : (
              <Archive className="h-4 w-4 mr-2" />
            )}
            Archive
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
