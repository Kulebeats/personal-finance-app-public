/**
 * TagsList row: colour dot, name, personal badge (CODE-004), usage count,
 * Edit button and the Archive/Delete actions menu.
 */

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Archive, MoreHorizontal, Trash2, User } from "lucide-react";
import type { Tag } from "@/lib/api";

interface TagRowProps {
  tag: Tag;
  onEdit: (tag: Tag) => void;
  onArchive: (tag: Tag) => void;
  onDelete: (tag: Tag) => void;
}

export function TagRow({ tag, onEdit, onArchive, onDelete }: TagRowProps) {
  return (
    <div
      className="flex items-center justify-between px-4 py-3"
    >
      <div className="flex items-center gap-3">
        <span
          className="h-3 w-3 rounded-full"
          style={{ backgroundColor: tag.color || "#A3A3A3" }}
          aria-hidden="true"
        />
        <div className="flex flex-col">
          <div className="flex items-center gap-2">
            <span className="font-medium">{tag.name}</span>
            {/* CODE-004: Member-specific tag indicator */}
            {tag.memberSpecific && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 text-xs">
                <User className="h-3 w-3" aria-hidden="true" />
                <span>Personal</span>
              </span>
            )}
          </div>
          <span className="text-xs text-muted-foreground">
            {tag.usageCount || 0} {tag.usageCount === 1 ? "transaction" : "transactions"}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => onEdit(tag)}
          aria-label={`Edit ${tag.name} tag`}
        >
          Edit
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              aria-label={`More actions for ${tag.name}`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => onArchive(tag)}>
              <Archive className="h-4 w-4 mr-2" />
              Archive
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => onDelete(tag)}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
