/**
 * List saved presets and delete your own (R11 / ORG-010).
 *
 * Delete lives here as a labelled button rather than inside a dropdown item,
 * so it can be reached with Tab and announced by a screen reader. Only the
 * owner can delete a preset (the server enforces this too); a household
 * member's shared preset is listed without a delete button.
 */
import { toastActionError } from "@/lib/actionErrorToast";
import { useLayoutEffect, useRef } from "react";
import { Star, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useProfile } from "@/hooks/use-settings";
import { captureOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";
import {
  UnconfirmedPresetWrite, useDeleteFilterPreset, type FilterPreset, type PresetReadControls,
} from "../../../hooks/useFilterPresets";
import { PresetReadFeedback } from "./PresetReadFeedback";

interface ManagePresetsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  context: FilterPreset["context"];
  presets: FilterPreset[];
  read: PresetReadControls;
}

export function ManagePresetsDialog({ open, onOpenChange, context, presets, read }: ManagePresetsDialogProps) {
  const { data: profile, isError, fetchStatus } = useProfile();
  const deletePreset = useDeleteFilterPreset();
  const pending = useRef<object | null>(null);
  useLayoutEffect(() => () => { pending.current = null; }, []);
  const canDelete = (preset: FilterPreset) =>
    !isError && fetchStatus !== "paused" && preset.userId === profile?.id;

  const handleDelete = async (preset: FilterPreset) => {
    if (!open || pending.current || deletePreset.isPending || !canDelete(preset) || !read.isCurrent(preset)) return;
    const operation = captureOperationLifetime();
    if (operation?.expectations && operation.expectations.subject !== preset.userId) return;
    const attempt = {};
    pending.current = attempt;
    const isActive = () => pending.current === attempt && operation === captureOperationLifetime();
    try {
      await deletePreset.mutateAsync({
        id: preset.id, context, verifyCurrent: () => isActive() && read.isCurrent(preset),
      });
      if (isActive()) toast.success(`Deleted preset "${preset.name}"`);
    } catch (error) {
      if (!isActive() || error instanceof StaleOperationError) return;
      if (error instanceof UnconfirmedPresetWrite) {
        toast.error("Could not confirm the deletion. Check saved presets before trying again.");
      } else {
        toastActionError("Failed to delete preset", error, "Check saved presets before trying again.");
      }
    } finally {
      if (pending.current === attempt) pending.current = null;
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) pending.current = null;
      onOpenChange(next);
    }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Manage Filter Presets</DialogTitle>
          <DialogDescription>Delete presets you no longer need.</DialogDescription>
        </DialogHeader>
        {read.status !== "ready" ? (
          <PresetReadFeedback read={read} />
        ) : presets.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">No saved presets</p>
        ) : (
          <ul className="divide-y" aria-label="Saved presets">
            {presets.map((preset) => (
              <li key={preset.id} className="flex items-center justify-between gap-2 py-2">
                <span className="flex items-center gap-2 text-sm">
                  {preset.isDefault && <Star className="h-3 w-3 text-amber-500" aria-hidden="true" />}
                  {preset.name}
                  {preset.isDefault && <span className="text-xs text-muted-foreground">(default)</span>}
                  {preset.isShared && <span className="text-xs text-muted-foreground">(shared)</span>}
                </span>
                {canDelete(preset) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleDelete(preset)}
                    disabled={deletePreset.isPending}
                    aria-label={`Delete preset ${preset.name}`}
                  >
                    <Trash2 className="h-4 w-4 text-destructive" aria-hidden="true" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
