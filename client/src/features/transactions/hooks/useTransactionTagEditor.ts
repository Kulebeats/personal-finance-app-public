/**
 * Tag editing for the transaction detail modal (T-07: tags are added and
 * removed by tag ID, never by name). Extracted from TransactionDetailModal;
 * the modal calls it before its early return, so the mutation observers live
 * exactly as long as they did inline.
 */

import { useMemo, useState, type KeyboardEvent } from "react";
import {
  useTransactionTags,
  useAddTagsToTransaction,
  useRemoveTagFromTransaction,
  useCreateTag,
  useTags,
} from "@/hooks/useTags";

export function useTransactionTagEditor(transactionId: string) {
  // Tag hooks - use IDs, not names (T-07 fix)
  const { data: allTags = [] } = useTags();
  const { data: transactionTags = [] } = useTransactionTags(transactionId);
  const addTagMutation = useAddTagsToTransaction();
  const removeTagMutation = useRemoveTagFromTransaction();
  const createTagMutation = useCreateTag();

  const [newTag, setNewTag] = useState("");

  // Get tag IDs that are already on this transaction
  const currentTagIds = useMemo(
    () => new Set(transactionTags.map((t) => t.id)),
    [transactionTags],
  );

  // T-07: Handle adding tags using tag IDs, not names
  const handleAddTag = async (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && newTag.trim()) {
      e.preventDefault();
      const tagName = newTag.trim();

      // Find existing tag by name
      const existingTag = allTags.find(
        (t) => t.name.toLowerCase() === tagName.toLowerCase(),
      );

      if (existingTag) {
        // Add existing tag by ID
        if (!currentTagIds.has(existingTag.id)) {
          addTagMutation.mutate({
            transactionId,
            tagIds: [existingTag.id],
          });
        }
      } else {
        // Create new tag first, then add it
        createTagMutation.mutate(
          { name: tagName },
          {
            onSuccess: (createdTag) => {
              addTagMutation.mutate({
                transactionId,
                tagIds: [createdTag.id],
              });
            },
          },
        );
      }
      setNewTag("");
    }
  };

  // T-07: Handle removing tags using tag ID, not name
  const handleRemoveTag = (tagId: string) => {
    removeTagMutation.mutate({
      transactionId,
      tagId,
    });
  };

  return {
    transactionTags,
    newTag,
    setNewTag,
    handleAddTag,
    handleRemoveTag,
    isRemovePending: removeTagMutation.isPending,
    isAddPending: addTagMutation.isPending || createTagMutation.isPending,
  };
}

export type TransactionTagEditor = ReturnType<typeof useTransactionTagEditor>;
