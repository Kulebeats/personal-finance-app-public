import type { Merchant } from "@/hooks/use-settings";
import type { UseMerchantFormDialogResult } from "./useMerchantFormDialog";
import type { UseMerchantMergePreviewResult } from "./useMerchantMergePreview";
import type { UseMerchantBulkActionsResult } from "./useMerchantBulkActions";
import { getPresetLogoUrl } from "@/components/merchants/logoPresets";
import {
  useCreateMerchant,
  useUpdateMerchant,
  useMergeMerchants,
  useDeleteMerchant,
  useAddMerchantAlias,
  useUploadMerchantLogo,
  useDeleteMerchantLogo,
} from "@/hooks/use-settings";

interface MerchantHandlersParams {
  formDialog: UseMerchantFormDialogResult;
  writingMerchant: { current: boolean };
  mergePreview: UseMerchantMergePreviewResult;
  bulkActions: UseMerchantBulkActionsResult;
  mutations: {
    updateMerchant: ReturnType<typeof useUpdateMerchant>;
    createMerchant: ReturnType<typeof useCreateMerchant>;
    mergeMerchants: ReturnType<typeof useMergeMerchants>;
    deleteMerchant: ReturnType<typeof useDeleteMerchant>;
    addMerchantAlias: ReturnType<typeof useAddMerchantAlias>;
    uploadMerchantLogo: ReturnType<typeof useUploadMerchantLogo>;
    deleteMerchantLogo: ReturnType<typeof useDeleteMerchantLogo>;
  };
  merchants: Merchant[] | undefined;
  mergeSource: string | null;
  setMergeSource: (source: string | null) => void;
  setIsApplyingLogoPresets: (applying: boolean) => void;
}

export function useMerchantHandlers({
  formDialog,
  writingMerchant,
  mergePreview,
  bulkActions,
  mutations,
  merchants,
  mergeSource,
  setMergeSource,
  setIsApplyingLogoPresets,
}: MerchantHandlersParams) {
  const handleMergePreviewConfirm = async () => {
    const {
      mergePreviewGroup,
      mergePreviewTarget,
      mergePreviewSelection,
      mergePreviewLogoSource,
    } = mergePreview.state;
    if (!mergePreviewGroup?.length || !mergePreviewTarget) return;

    const groupKey = mergePreview.actions.getDuplicateKey(mergePreviewGroup);
    const selectedIds = mergePreviewGroup
      .filter((merchant: Merchant) => mergePreviewSelection[merchant.id])
      .map((merchant: Merchant) => merchant.id);

    if (selectedIds.length < 2) return;

    mergePreview.setMergingDuplicateKey(groupKey);
    const sources = selectedIds.filter((id: string) => id !== mergePreviewTarget);
    try {
      const targetMerchant = mergePreviewGroup.find(
        (merchant: Merchant) => merchant.id === mergePreviewTarget
      );
      const logoSource = mergePreviewGroup.find(
        (merchant: Merchant) => merchant.id === mergePreviewLogoSource
      );
      const targetLogo = targetMerchant?.logoUrl ?? null;
      const chosenLogo = logoSource?.logoUrl ?? null;
      if (targetMerchant && chosenLogo !== targetLogo) {
        await mutations.updateMerchant.mutateAsync({
          id: targetMerchant.id,
          data: { logoUrl: chosenLogo },
        });
      }

      for (const sourceId of sources) {
        await mutations.mergeMerchants.mutateAsync({
          sourceId,
          targetId: mergePreviewTarget,
        });
      }
    } catch {
      // Each mutation shows its own error, and the refreshed list shows which merges went through.
    } finally {
      mergePreview.setMergingDuplicateKey(null);
      mergePreview.actions.resetMergePreview();
      bulkActions.actions.setBulkSelection({});
      bulkActions.actions.setBulkMergeTarget("");
    }
  };

  const handleMerge = () => {
    if (!mergeSource || !formDialog.state.mergeTarget) return;
    mutations.mergeMerchants.mutate(
      { sourceId: mergeSource, targetId: formDialog.state.mergeTarget },
      {
        onSuccess: () => {
          setMergeSource(null);
          formDialog.actions.setMergeTarget("");
        },
      }
    );
  };

  const uploadLogo = async (id: string, file: File, submittedUrl: string) => {
    const draft = formDialog.actions.getDraft();
    try {
      const { logoUrl } = await mutations.uploadMerchantLogo.mutateAsync({ id, file });
      if (formDialog.actions.getDraft() === draft) {
        formDialog.actions.showSavedLogo(logoUrl, submittedUrl, file);
      }
      return true;
    } catch {
      // The upload mutation shows the specific error. Keep the file available for retry.
      return false;
    }
  };

  const handleSaveMerchant = async () => {
    const { merchantForm, editingMerchant, logoFile } = formDialog.state;
    const draft = formDialog.actions.getDraft();
    if (!draft || writingMerchant.current || !merchantForm.name.trim()) return;
    const submittedRevision = draft.revision;
    const logoUrl = merchantForm.logoUrl.trim() || null;
    const payload = {
      name: merchantForm.name.trim(),
      category: merchantForm.category.trim() || null,
      defaultCategoryId:
        merchantForm.defaultCategoryId === "none"
          ? null
          : merchantForm.defaultCategoryId || null,
      notes: merchantForm.notes.trim() || null,
      isActive: merchantForm.isActive,
    };

    writingMerchant.current = true;
    try {
      const savedMerchant = editingMerchant
        ? await mutations.updateMerchant.mutateAsync({
            id: editingMerchant.id,
            // Upload and Remove save the logo themselves; send it only when its URL was edited here.
            data: logoUrl === (editingMerchant.logoUrl || null) ? payload : { ...payload, logoUrl },
          })
        : await mutations.createMerchant.mutateAsync({ ...payload, logoUrl });

      if (formDialog.actions.getDraft() !== draft) return;
      // Bind the saved ID before uploading so a failed upload can retry as an edit.
      formDialog.actions.setEditingMerchant(savedMerchant);
      if (logoFile && !(await uploadLogo(savedMerchant.id, logoFile, merchantForm.logoUrl))) {
        if (formDialog.actions.getDraft() === draft) formDialog.actions.markLogoUploadFailed(logoFile);
        return;
      }
      if (formDialog.actions.getDraft() === draft && draft.revision === submittedRevision) {
        formDialog.actions.setDialogOpen(false);
      }
    } catch (error) {
      console.error("Failed to save merchant:", error);
    } finally {
      writingMerchant.current = false;
    }
  };

  const handleDeleteMerchant = () => {
    const { editingMerchant, deleteAction, mergeTarget, deleteAcknowledged } =
      formDialog.state;
    if (!editingMerchant || !deleteAcknowledged) return;
    const closeDialog = {
      onSuccess: () => {
        formDialog.actions.setDialogOpen(false);
        formDialog.actions.setEditingMerchant(null);
      },
    };
    if (deleteAction === "merge") {
      // The merge endpoint moves the transactions and records the undo.
      if (!mergeTarget) return;
      mutations.mergeMerchants.mutate(
        { sourceId: editingMerchant.id, targetId: mergeTarget },
        closeDialog
      );
      return;
    }
    mutations.deleteMerchant.mutate(
      { id: editingMerchant.id, options: { action: "soft" } },
      closeDialog
    );
  };

  const handleAddAlias = () => {
    const { editingMerchant, aliasInput } = formDialog.state;
    const draft = formDialog.actions.getDraft();
    if (!editingMerchant || !draft || !aliasInput.trim()) return;
    // A refused alias stays in the field to correct.
    mutations.addMerchantAlias.mutate(
      { merchantId: editingMerchant.id, aliasName: aliasInput.trim() },
      {
        onSuccess: () => {
          if (formDialog.actions.getDraft() === draft) {
            formDialog.actions.clearSavedAlias(aliasInput);
          }
        },
      },
    );
  };

  const handleUploadLogo = async () => {
    const { editingMerchant, logoFile, merchantForm } = formDialog.state;
    if (!editingMerchant || !logoFile || !formDialog.actions.getDraft() || writingMerchant.current) return;
    writingMerchant.current = true;
    try {
      await uploadLogo(editingMerchant.id, logoFile, merchantForm.logoUrl);
    } finally {
      writingMerchant.current = false;
    }
  };

  const handleRemoveLogo = async () => {
    const { editingMerchant, merchantForm, logoFile } = formDialog.state;
    const draft = formDialog.actions.getDraft();
    if (!editingMerchant || !draft || writingMerchant.current) return;
    writingMerchant.current = true;
    try {
      await mutations.deleteMerchantLogo.mutateAsync(editingMerchant.id);
      if (formDialog.actions.getDraft() === draft) {
        formDialog.actions.showSavedLogo(null, merchantForm.logoUrl, logoFile);
      }
    } catch {
      // The remove mutation shows the error and the current logo stays visible.
    } finally {
      writingMerchant.current = false;
    }
  };

  const applyLogoPresets = async () => {
    if (!merchants || mutations.updateMerchant.isPending) return;
    setIsApplyingLogoPresets(true);
    try {
      for (const merchant of merchants) {
        if (merchant.logoUrl) continue;
        const presetUrl = getPresetLogoUrl(merchant.name);
        if (!presetUrl) continue;
        await mutations.updateMerchant.mutateAsync({
          id: merchant.id,
          data: { logoUrl: presetUrl },
        });
      }
    } finally {
      setIsApplyingLogoPresets(false);
    }
  };

  return {
    handleMergePreviewConfirm,
    handleMerge,
    handleSaveMerchant,
    handleDeleteMerchant,
    handleAddAlias,
    handleUploadLogo,
    handleRemoveLogo,
    applyLogoPresets,
  };
}
