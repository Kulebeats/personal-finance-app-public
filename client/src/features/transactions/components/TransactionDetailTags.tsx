/**
 * Tags section of the transaction detail modal (T-07: tag objects with IDs
 * instead of names). Presentational; the editor state and mutations come from
 * `useTransactionTagEditor`, called in the modal.
 */

import { X, Tag } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TransactionTagEditor } from "../hooks/useTransactionTagEditor";

interface TransactionDetailTagsProps {
  editor: TransactionTagEditor;
}

export function TransactionDetailTags({ editor }: TransactionDetailTagsProps) {
  return (
    <div className="space-y-2">
      <Label>Tags</Label>
      <div className="flex flex-wrap gap-2 p-3 border rounded-md min-h-[50px]">
        {editor.transactionTags.map((tag) => (
          <div
            key={tag.id}
            className="bg-muted px-2 py-1 rounded text-sm flex items-center gap-1"
          >
            <Tag className="w-3 h-3" />
            {tag.name}
            <button
              aria-label={`Remove tag ${tag.name}`}
              onClick={() => editor.handleRemoveTag(tag.id)}
              className="ml-1 hover:text-destructive p-1"
              disabled={editor.isRemovePending}
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        ))}
        <Input
          aria-label="Add tag"
          value={editor.newTag}
          onChange={(e) => editor.setNewTag(e.target.value)}
          onKeyDown={editor.handleAddTag}
          placeholder="Add tag..."
          className="flex-1 min-w-[100px] h-7 border-0 shadow-none"
          disabled={editor.isAddPending}
        />
      </div>
    </div>
  );
}
