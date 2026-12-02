import { Button } from "@/components/ui/button";
import { Loader2, Trash2, Archive } from "lucide-react";

/**
 * AccountActionsSection - Extracted from EditAccountModal (Rule 2 LOC)
 * Archive/restore and two-step delete buttons of the edit modal.
 */
export interface AccountActionsSectionProps {
  isArchived: boolean;
  isSaving: boolean;
  isDeleting: boolean;
  showDeleteConfirm: boolean;
  onShowDeleteConfirmChange: (value: boolean) => void;
  onArchive: () => void;
  onDelete: () => void;
}

export function AccountActionsSection({
  isArchived,
  isSaving,
  isDeleting,
  showDeleteConfirm,
  onShowDeleteConfirmChange,
  onArchive,
  onDelete,
}: AccountActionsSectionProps) {
  return (
    <div className="space-y-3">
      <h4 className="text-sm font-medium">Actions</h4>

      <Button
        variant="outline"
        className="w-full justify-start"
        onClick={onArchive}
        disabled={isSaving}
      >
        <Archive className="mr-2 h-4 w-4" />
        {isArchived ? "Restore account" : "Archive account"}
      </Button>

      {showDeleteConfirm ? (
        <div className="flex gap-2">
          <Button
            variant="destructive"
            className="flex-1"
            onClick={onDelete}
            disabled={isSaving}
          >
            {isDeleting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              "Confirm Delete"
            )}
          </Button>
          <Button
            variant="outline"
            onClick={() => onShowDeleteConfirmChange(false)}
            disabled={isSaving}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          variant="outline"
          className="w-full justify-start text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-900/30"
          onClick={() => onShowDeleteConfirmChange(true)}
          disabled={isSaving}
        >
          <Trash2 className="mr-2 h-4 w-4" />
          Delete account
        </Button>
      )}
    </div>
  );
}
