import { useState, useEffect } from "react";
import { usePreviewRule, RULE_PREVIEW_LIMIT } from "@/hooks/use-settings";
import {
  Rule,
  RuleCondition,
  RuleAction,
  RuleEditorSaveData,
} from "../types";
import { getDefaultCondition, getDefaultAction, RULE_OWNER_CHOICE_ERROR, toTagIds } from "../constants";

export const EMPTY_TAGS_ERROR =
  "Choose at least one tag for every Add tags action, or remove the action.";

export interface UseRuleEditorStateProps {
  rule?: Rule | null;
  open: boolean;
  onSave: (ruleData: RuleEditorSaveData) => Promise<void>;
  onOpenChange: (open: boolean) => void;
}

/** What the editor opens with: the stored rule, or a new rule's defaults. */
function openingDraft(rule?: Rule | null): RuleEditorSaveData {
  return {
    name: rule?.name ?? "",
    conditions: rule?.conditions ?? [getDefaultCondition("merchant_name")],
    conditionLogic: rule?.conditionLogic ?? "all",
    actions: rule?.actions ?? [getDefaultAction("categorize")],
    enabled: rule?.enabled ?? true,
    priority: rule?.priority || 0,
    applyToPast: rule?.applyToPast ?? false,
  };
}

/**
 * Custom hook for managing RuleEditorModal form state and actions.
 */
export function useRuleEditorState({
  rule,
  open,
  onSave,
  onOpenChange,
}: UseRuleEditorStateProps) {
  const [activeTab, setActiveTab] = useState("settings");
  const [name, setName] = useState("");
  const [conditionLogic, setConditionLogic] = useState<"all" | "any">("all");
  const [conditions, setConditions] = useState<RuleCondition[]>([]);
  const [actions, setActions] = useState<RuleAction[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [priority, setPriority] = useState(0);
  const [applyToPast, setApplyToPast] = useState(false);
  const [previewCount, setPreviewCount] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [hasTriedSave, setHasTriedSave] = useState(false);
  const [opened, setOpened] = useState(() => openingDraft(rule));

  // Initialize form when rule changes
  useEffect(() => {
    const draft = openingDraft(rule);
    setOpened(draft);
    setName(draft.name);
    setConditionLogic(draft.conditionLogic);
    setConditions(draft.conditions);
    setActions(draft.actions);
    setEnabled(draft.enabled);
    setPriority(draft.priority);
    setApplyToPast(draft.applyToPast);
    setPreviewCount(0);
    setHasTriedSave(false);
  }, [rule, open]);

  const previewMutation = usePreviewRule();

  // Fetch preview when conditions change
  useEffect(() => {
    if (activeTab === "preview") {
      const enabledConditions = conditions.filter((c) => c.enabled);
      if (enabledConditions.length > 0) {
        previewMutation.mutate({
          conditions: enabledConditions,
          conditionLogic,
          limit: RULE_PREVIEW_LIMIT,
        });
      }
    }
  }, [activeTab, conditions, conditionLogic]);

  // Update badge count
  useEffect(() => {
    if (previewMutation.data?.count !== undefined) {
      setPreviewCount(previewMutation.data.count);
    }
  }, [previewMutation.data]);

  const updateCondition = (index: number, updates: Partial<RuleCondition>) => {
    setConditions((prev) =>
      prev.map((c, i) => (i === index ? { ...c, ...updates } : c)),
    );
  };

  const addCondition = (type: string) => {
    setConditions((prev) => [...prev, getDefaultCondition(type)]);
  };

  const removeCondition = (index: number) => {
    setConditions((prev) => prev.filter((_, i) => i !== index));
  };

  const updateAction = (index: number, updates: Partial<RuleAction>) => {
    setActions((prev) =>
      prev.map((a, i) => (i === index ? { ...a, ...updates } : a)),
    );
  };

  const addAction = (type: string) => {
    setActions((prev) => [...prev, getDefaultAction(type)]);
  };

  const removeAction = (index: number) => {
    setActions((prev) => prev.filter((_, i) => i !== index));
  };

  // The server rejects an add_tags action with no tag, disabled actions included.
  const hasEmptyTagAction = actions.some(
    (a) => a.type === "add_tags" && toTagIds(a.value).length === 0,
  );

  // The save contract validates owner references for disabled actions too.
  const hasUnsetOwnerAction = actions.some(
    (action) => action.type === "set_owner" && typeof action.value !== "string",
  );

  const actionError = hasUnsetOwnerAction
    ? RULE_OWNER_CHOICE_ERROR
    : hasEmptyTagAction ? EMPTY_TAGS_ERROR : null;

  const draft: RuleEditorSaveData = { name, conditions, conditionLogic, actions, enabled, priority, applyToPast };

  const handleSave = async () => {
    if (!name.trim()) return;
    if (actionError) {
      setHasTriedSave(true);
      return;
    }

    setIsSaving(true);
    try {
      await onSave(draft);
      onOpenChange(false);
    } catch {
      // The save reports its own error; the editor stays open with the draft for a retry.
    } finally {
      setIsSaving(false);
    }
  };

  const enabledConditions = conditions.filter((c) => c.enabled);
  const enabledActions = actions.filter((a) => a.enabled);

  return {
    // Tab state
    activeTab,
    setActiveTab,

    // Form state
    name,
    setName,
    conditionLogic,
    setConditionLogic,
    conditions,
    actions,
    enabled,
    setEnabled,
    priority,
    setPriority,
    applyToPast,
    setApplyToPast,
    previewCount,
    isSaving,
    saveError: hasTriedSave ? actionError : null,
    // By content: a new rule's default condition and action are not changes.
    hasUnsavedChanges: JSON.stringify(draft) !== JSON.stringify(opened),

    // Computed
    enabledConditions,
    enabledActions,

    // Preview mutation
    previewMutation,

    // Actions
    updateCondition,
    addCondition,
    removeCondition,
    updateAction,
    addAction,
    removeAction,
    handleSave,
  };
}
