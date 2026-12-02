/**
 * TagsList merge dialog (FUNC-001). Presentational; TagsList owns the
 * selection, the target tag and the merge mutation.
 */

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { Loader2, Merge } from "lucide-react";
import type { Tag } from "@/lib/api";

interface MergeTagsDialogProps {
  tags: Tag[] | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedForMerge: string[];
  onToggleSelection: (tagId: string) => void;
  targetTagId: string;
  onTargetTagChange: (tagId: string) => void;
  isPending: boolean;
  onMerge: () => void;
}

export function MergeTagsDialog({
  tags,
  open,
  onOpenChange,
  selectedForMerge,
  onToggleSelection,
  targetTagId,
  onTargetTagChange,
  isPending,
  onMerge,
}: MergeTagsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Merge Tags</DialogTitle>
          <DialogDescription>
            Select tags to merge and choose a target tag. All transactions
            from selected tags will be moved to the target tag.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
          <div className="space-y-2">
            <Label>Select tags to merge</Label>
            <div className="max-h-48 overflow-y-auto rounded-md border p-2 space-y-2">
              {tags?.map((tag) => (
                <div
                  key={tag.id}
                  className="flex items-center gap-3 p-2 hover:bg-muted rounded"
                >
                  <Checkbox
                    id={`merge-${tag.id}`}
                    checked={selectedForMerge.includes(tag.id)}
                    onCheckedChange={() => onToggleSelection(tag.id)}
                    aria-label={`Select ${tag.name} for merge`}
                  />
                  <span
                    className="h-3 w-3 rounded-full flex-shrink-0"
                    style={{ backgroundColor: tag.color || "#A3A3A3" }}
                    aria-hidden="true"
                  />
                  <label
                    htmlFor={`merge-${tag.id}`}
                    className="flex-1 cursor-pointer text-sm"
                  >
                    {tag.name}
                    <span className="text-muted-foreground ml-2">
                      ({tag.usageCount || 0})
                    </span>
                  </label>
                </div>
              ))}
            </div>
          </div>

          {selectedForMerge.length >= 2 && (
            <div className="space-y-2">
              <Label htmlFor="target-tag">Merge into (target tag)</Label>
              <Select value={targetTagId} onValueChange={onTargetTagChange}>
                <SelectTrigger id="target-tag">
                  <SelectValue placeholder="Select target tag" />
                </SelectTrigger>
                <SelectContent>
                  {tags
                    ?.filter((tag) => selectedForMerge.includes(tag.id))
                    .map((tag) => (
                      <SelectItem key={tag.id} value={tag.id}>
                        <div className="flex items-center gap-2">
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: tag.color || "#A3A3A3" }}
                          />
                          {tag.name}
                        </div>
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {selectedForMerge.length - 1} tag(s) will be merged into the
                target and deleted.
              </p>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            onClick={onMerge}
            disabled={
              selectedForMerge.length < 2 ||
              !targetTagId ||
              isPending
            }
          >
            {isPending ? (
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
            ) : (
              <Merge className="h-4 w-4 mr-2" />
            )}
            Merge Tags
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
