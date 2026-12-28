/**
 * Save the current Transactions filters as a named preset (R11 / ORG-010).
 */
import { toastActionError } from "@/lib/actionErrorToast";
import { useLayoutEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { captureOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";
import type { TransactionFilters } from "../../../types";
import { transactionFiltersToPreset } from "../../../filterPresetFilters";
import {
  UnconfirmedPresetWrite, useCreateFilterPreset, type FilterPreset, type PresetReadControls,
} from "../../../hooks/useFilterPresets";
import { PresetReadFeedback } from "./PresetReadFeedback";

interface SavePresetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  context: FilterPreset["context"];
  currentFilters: TransactionFilters;
  read: PresetReadControls;
}

export function SavePresetDialog({ open, onOpenChange, context, currentFilters, read }: SavePresetDialogProps) {
  const [presetName, setPresetName] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [isShared, setIsShared] = useState(false);
  const createPreset = useCreateFilterPreset();
  const name = presetName.trim();
  const pending = useRef<object | null>(null);
  useLayoutEffect(() => () => { pending.current = null; }, []);

  const close = () => {
    pending.current = null;
    onOpenChange(false);
    setPresetName("");
    setIsDefault(false);
    setIsShared(false);
  };

  const handleSave = async () => {
    if (!open || pending.current || createPreset.isPending || !read.isCurrent()) return;
    if (!name) {
      toast.error("Please enter a preset name");
      return;
    }
    const operation = captureOperationLifetime();
    const attempt = {};
    pending.current = attempt;
    const isActive = () => pending.current === attempt && operation === captureOperationLifetime();
    try {
      await createPreset.mutateAsync({
        name,
        context,
        filters: transactionFiltersToPreset(currentFilters),
        isDefault,
        isShared,
        verifyCurrent: () => isActive() && read.isCurrent(),
      });
      if (!isActive()) return;
      toast.success(`Saved preset "${name}"`);
      close();
    } catch (error) {
      if (!isActive() || error instanceof StaleOperationError) return;
      if (error instanceof UnconfirmedPresetWrite) {
        toast.error("Could not confirm the save. Check saved presets before trying again.");
      } else {
        toastActionError("Failed to save preset", error, "Check saved presets before trying again.");
      }
    } finally {
      if (pending.current === attempt) pending.current = null;
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save Filter Preset</DialogTitle>
          <DialogDescription>Save your current filter settings for quick access later.</DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4 py-4"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="preset-name">Preset Name</Label>
            <Input
              id="preset-name"
              value={presetName}
              onChange={(event) => {
                if (!pending.current) setPresetName(event.target.value);
              }}
              placeholder="e.g., Monthly Groceries"
              maxLength={100}
              disabled={createPreset.isPending}
              autoFocus
            />
          </div>

          <div className="flex items-start space-x-2">
            <Checkbox
              id="is-default"
              checked={isDefault}
              disabled={createPreset.isPending}
              onCheckedChange={(checked) => {
                if (!pending.current) setIsDefault(checked === true);
              }}
              aria-describedby="is-default-hint"
            />
            <div className="space-y-1">
              <Label htmlFor="is-default" className="text-sm font-normal">Set as default preset</Label>
              <p id="is-default-hint" className="text-xs text-muted-foreground">
                Applied when you open Transactions, and when you clear filters.
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <Checkbox
              id="is-shared"
              checked={isShared}
              disabled={createPreset.isPending}
              onCheckedChange={(checked) => {
                if (!pending.current) setIsShared(checked === true);
              }}
            />
            <Label htmlFor="is-shared" className="text-sm font-normal">Share with household members</Label>
          </div>

          <PresetReadFeedback read={read} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button type="submit" disabled={createPreset.isPending || !name || read.status !== "ready"}>
              {createPreset.isPending ? "Saving..." : <><Check className="h-4 w-4 mr-2" />Save Preset</>}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
