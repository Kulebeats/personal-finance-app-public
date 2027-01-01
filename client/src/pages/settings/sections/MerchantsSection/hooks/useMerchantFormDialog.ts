import { useEffect, useMemo, useRef, useState } from "react";
import type { Merchant } from "@/hooks/use-settings";
import { findMerchantLogoPreset } from "@/components/merchants/logoPresets";

/** The delete options the settings dialog offers (ORG-007): archive or merge. */
export type DeleteAction = "soft" | "merge";

export type MerchantFormState = {
  name: string;
  logoUrl: string;
  category: string;
  defaultCategoryId: string;
  notes: string;
  isActive: boolean;
};

const DEFAULT_FORM_STATE: MerchantFormState = {
  name: "",
  logoUrl: "",
  category: "",
  defaultCategoryId: "none",
  notes: "",
  isActive: true,
};

type MerchantDraft = { revision: number };

export interface MerchantFormDialogState {
  editingMerchant: Merchant | null;
  isDialogOpen: boolean;
  merchantForm: MerchantFormState;
  aliasInput: string;
  logoFile: File | null;
  logoUploadFailed: boolean;
  deleteAction: DeleteAction;
  mergeTarget: string;
  deleteAcknowledged: boolean;
}

export interface MerchantFormDialogActions {
  setEditingMerchant: React.Dispatch<React.SetStateAction<Merchant | null>>;
  setDialogOpen: (open: boolean) => void;
  setMerchantForm: React.Dispatch<React.SetStateAction<MerchantFormState>>;
  setAliasInput: (alias: string) => void;
  clearSavedAlias: (submittedAlias: string) => void;
  setLogoFile: (file: File | null) => void;
  markLogoUploadFailed: (file: File) => void;
  getDraft: () => MerchantDraft | null;
  showSavedLogo: (logoUrl: string | null, submittedUrl: string, submittedFile: File | null) => void;
  setDeleteAction: (action: DeleteAction) => void;
  setMergeTarget: (target: string) => void;
  setDeleteAcknowledged: (acknowledged: boolean) => void;
  openCreate: () => void;
  openEdit: (merchant: Merchant) => void;
}

export interface MerchantFormDialogDerived {
  logoPreset: ReturnType<typeof findMerchantLogoPreset>;
}

export interface UseMerchantFormDialogResult {
  state: MerchantFormDialogState;
  actions: MerchantFormDialogActions;
  derived: MerchantFormDialogDerived;
}

export function useMerchantFormDialog(
  merchants: Merchant[] | undefined
): UseMerchantFormDialogResult {
  const [editingMerchant, setEditingMerchant] = useState<Merchant | null>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [merchantForm, setForm] =
    useState<MerchantFormState>(DEFAULT_FORM_STATE);
  const [aliasInput, setAlias] = useState("");
  const [logoFile, setFile] = useState<File | null>(null);
  const [failedLogoFile, setFailedLogoFile] = useState<File | null>(null);
  const [deleteAction, setDeleteAction] = useState<DeleteAction>("soft");
  const [mergeTarget, setMergeTarget] = useState<string>("");
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false);

  // Reopening the same merchant starts a new draft.
  const currentDraft = useRef<MerchantDraft | null>(null);
  useEffect(() => () => { currentDraft.current = null; }, []);

  // Merge default target effect
  useEffect(() => {
    if (!editingMerchant) return;
    if (deleteAction !== "merge") return;
    if (mergeTarget) return;
    const fallbackTarget = merchants?.find(
      (merchant) => merchant.id !== editingMerchant.id
    );
    if (fallbackTarget) {
      setMergeTarget(fallbackTarget.id);
    }
  }, [deleteAction, editingMerchant, mergeTarget, merchants]);

  // Reset the acknowledgement when the action changes or the dialog closes
  useEffect(() => {
    setDeleteAcknowledged(false);
  }, [deleteAction, isDialogOpen]);

  const setDialogOpen = (open: boolean) => {
    if (open) currentDraft.current ??= { revision: 0 };
    else currentDraft.current = null;
    setIsDialogOpen(open);
  };

  const openDraft = () => {
    currentDraft.current = { revision: 0 };
    setAlias("");
    setFile(null);
    setFailedLogoFile(null);
    setDeleteAction("soft");
    setIsDialogOpen(true);
  };

  const markDraftEdited = () => {
    if (currentDraft.current) currentDraft.current.revision++;
  };

  const setMerchantForm: MerchantFormDialogActions["setMerchantForm"] = (next) => {
    markDraftEdited();
    setForm(next);
  };

  const setAliasInput = (next: string) => {
    markDraftEdited();
    setAlias(next);
  };

  const clearSavedAlias = (submittedAlias: string) => {
    setAlias((prev) => prev === submittedAlias ? "" : prev);
  };

  const setLogoFile: MerchantFormDialogActions["setLogoFile"] = (next) => {
    markDraftEdited();
    setFile(next);
    setFailedLogoFile(null);
  };

  const openCreate = () => {
    setEditingMerchant(null);
    setForm(DEFAULT_FORM_STATE);
    openDraft();
  };

  const openEdit = (merchant: Merchant) => {
    setEditingMerchant(merchant);
    setForm({
      name: merchant.name,
      logoUrl: merchant.logoUrl || "",
      category: merchant.category || "",
      defaultCategoryId: merchant.defaultCategoryId || "none",
      notes: merchant.notes || "",
      isActive: merchant.isActive ?? true,
    });
    openDraft();
  };

  const showSavedLogo: MerchantFormDialogActions["showSavedLogo"] = (logoUrl, submittedUrl, submittedFile) => {
    setEditingMerchant((prev) => prev && { ...prev, logoUrl });
    setForm((prev) => prev.logoUrl === submittedUrl ? { ...prev, logoUrl: logoUrl ?? "" } : prev);
    setFile((prev) => prev === submittedFile ? null : prev);
    setFailedLogoFile(null);
  };

  const logoPreset = useMemo(
    () => findMerchantLogoPreset(merchantForm.name),
    [merchantForm.name]
  );

  return {
    state: {
      editingMerchant,
      isDialogOpen,
      merchantForm,
      aliasInput,
      logoFile,
      logoUploadFailed: logoFile !== null && logoFile === failedLogoFile,
      deleteAction,
      mergeTarget,
      deleteAcknowledged,
    },
    actions: {
      setEditingMerchant,
      setDialogOpen,
      setMerchantForm,
      setAliasInput,
      clearSavedAlias,
      setLogoFile,
      markLogoUploadFailed: setFailedLogoFile,
      getDraft: () => currentDraft.current,
      showSavedLogo,
      setDeleteAction,
      setMergeTarget,
      setDeleteAcknowledged,
      openCreate,
      openEdit,
    },
    derived: {
      logoPreset,
    },
  };
}

export { type MerchantFormState as MerchantFormStateType };
