/**
 * TagsList Component
 *
 * Displays a list of tags with edit/delete/merge/archive actions and transaction counts.
 * CODE-004: Shows member-specific tags with owner indicator.
 * FUNC-001: Tag merge functionality
 * FUNC-002: Tag archive functionality
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Loader2, Merge, Plus } from "lucide-react";
import { useTags, useDeleteTag, useMergeTags, useArchiveTag } from "@/hooks";
import { TagModal } from "./TagModal";
import { TagRow } from "./TagsList/components/TagRow";
import { ArchiveTagDialog, DeleteTagDialog } from "./TagsList/components/TagConfirmDialogs";
import { MergeTagsDialog } from "./TagsList/components/MergeTagsDialog";
import type { Tag } from "@/lib/api";

export function TagsList() {
  const { data: tags, isLoading, error } = useTags();
  const deleteTag = useDeleteTag();
  const mergeTags = useMergeTags();
  const archiveTag = useArchiveTag();

  const [modalOpen, setModalOpen] = useState(false);
  const [editingTag, setEditingTag] = useState<Tag | null>(null);
  const [deletingTag, setDeletingTag] = useState<Tag | null>(null);
  const [archivingTag, setArchivingTag] = useState<Tag | null>(null);

  // Merge state
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [selectedForMerge, setSelectedForMerge] = useState<string[]>([]);
  const [targetTagId, setTargetTagId] = useState<string>("");
  const selectedTargetTagId = selectedForMerge.includes(targetTagId) && tags?.some(tag => tag.id === targetTagId)
    ? targetTagId : "";

  const handleEdit = (tag: Tag) => {
    setEditingTag(tag);
    setModalOpen(true);
  };

  const handleCreate = () => {
    setEditingTag(null);
    setModalOpen(true);
  };

  const handleDelete = async () => {
    if (!deletingTag) return;
    try {
      await deleteTag.mutateAsync(deletingTag.id);
      setDeletingTag(null);
    } catch {
      // Error handled by mutation
    }
  };

  const handleArchive = async () => {
    if (!archivingTag) return;
    try {
      await archiveTag.mutateAsync(archivingTag.id);
      setArchivingTag(null);
    } catch {
      // Error handled by mutation
    }
  };

  const handleMerge = async () => {
    if (selectedForMerge.length < 2 || !selectedTargetTagId || mergeTags.isPending) return;
    const sourceIds = selectedForMerge.filter((id) => id !== selectedTargetTagId);

    try {
      await mergeTags.mutateAsync({
        sourceTagIds: sourceIds,
        targetTagId: selectedTargetTagId,
      });
      setMergeDialogOpen(false);
      setSelectedForMerge([]);
      setTargetTagId("");
    } catch {
      // Error handled by mutation
    }
  };

  const toggleMergeSelection = (tagId: string) => {
    if (tagId === targetTagId) setTargetTagId("");
    setSelectedForMerge((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    );
  };

  const openMergeDialog = () => {
    setSelectedForMerge([]);
    setTargetTagId("");
    setMergeDialogOpen(true);
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8" role="status" aria-live="polite">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden="true" />
        <span className="sr-only">Loading tags...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        Failed to load tags. Please try again.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold">Tags</h3>
        <div className="flex items-center gap-2">
          {tags && tags.length >= 2 && (
            <Button onClick={openMergeDialog} size="sm" variant="outline">
              <Merge className="h-4 w-4 mr-1" />
              Merge tags
            </Button>
          )}
          <Button onClick={handleCreate} size="sm">
            <Plus className="h-4 w-4 mr-1" />
            New tag
          </Button>
        </div>
      </div>

      {/* Tags list */}
      {tags && tags.length > 0 ? (
        <div className="divide-y rounded-lg border">
          {tags.map((tag) => (
            <TagRow
              key={tag.id}
              tag={tag}
              onEdit={handleEdit}
              onArchive={setArchivingTag}
              onDelete={setDeletingTag}
            />
          ))}
        </div>
      ) : (
        <div className="text-center py-8 text-muted-foreground border rounded-lg">
          <p>No tags yet.</p>
          <p className="text-sm mt-1">
            Create tags to organize your transactions.
          </p>
        </div>
      )}

      {/* Create/Edit Modal */}
      <TagModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        tag={editingTag}
      />

      {/* Delete Confirmation */}
      <DeleteTagDialog
        tag={deletingTag}
        isPending={deleteTag.isPending}
        onClose={() => setDeletingTag(null)}
        onConfirm={handleDelete}
      />

      {/* Archive Confirmation */}
      <ArchiveTagDialog
        tag={archivingTag}
        isPending={archiveTag.isPending}
        onClose={() => setArchivingTag(null)}
        onConfirm={handleArchive}
      />

      {/* Merge Tags Dialog */}
      <MergeTagsDialog
        tags={tags}
        open={mergeDialogOpen}
        onOpenChange={setMergeDialogOpen}
        selectedForMerge={selectedForMerge}
        onToggleSelection={toggleMergeSelection}
        targetTagId={selectedTargetTagId}
        onTargetTagChange={setTargetTagId}
        isPending={mergeTags.isPending}
        onMerge={handleMerge}
      />
    </div>
  );
}
