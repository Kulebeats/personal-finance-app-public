/**
 * EditAccountModal Component
 *
 * Modal for editing account properties including visibility toggles.
 */

import { useState, useEffect } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { AlertCircle, Loader2 } from "lucide-react";
import {
  useUpdateAccount,
  useUpdateAccountSettings,
  useDeleteAccount,
  useArchiveAccount,
} from "@/hooks";
import type { Account, UpdateAccountInput } from "@/lib/api";
import { parseMoneyString } from "@/lib/money";
import { AccountBasicInfoFields } from "./form/AccountBasicInfoFields";
import { AccountVisibilityFields } from "./form/AccountVisibilityFields";
import { AccountActionsSection } from "./form/AccountActionsSection";

interface EditAccountModalProps {
  account: Account;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function EditAccountModal({
  account,
  open,
  onOpenChange,
}: EditAccountModalProps) {
  const [name, setName] = useState(account.name);
  const [type, setType] = useState(account.type);
  const [institution, setInstitution] = useState(account.institution || "");
  const [estimatedValue, setEstimatedValue] = useState(
    account.estimatedValue || "",
  );
  const [purchaseDate, setPurchaseDate] = useState(account.purchaseDate || "");
  const [address, setAddress] = useState(account.address || "");
  const [isHidden, setIsHidden] = useState(account.isHidden);
  const [excludeFromNetWorth, setExcludeFromNetWorth] = useState(
    account.excludeFromNetWorth || false
  );
  const [hideTransactions, setHideTransactions] = useState(
    account.hideTransactions || false
  );
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const updateAccount = useUpdateAccount();
  const updateSettings = useUpdateAccountSettings();
  const deleteAccount = useDeleteAccount();
  const archiveAccount = useArchiveAccount();

  // Reset form when account changes
  useEffect(() => {
    setName(account.name);
    setType(account.type);
    setInstitution(account.institution || "");
    setEstimatedValue(account.estimatedValue || "");
    setPurchaseDate(account.purchaseDate || "");
    setAddress(account.address || "");
    setIsHidden(account.isHidden);
    setExcludeFromNetWorth(account.excludeFromNetWorth || false);
    setHideTransactions(account.hideTransactions || false);
  }, [account]);

  const handleSave = async () => {
    const updateData: UpdateAccountInput = {
      updatedAt: account.updatedAt,
    };

    if (name !== account.name) {
      updateData.name = name;
    }
    if (type !== account.type) {
      updateData.type = type;
    }
    if (institution !== (account.institution || "")) {
      updateData.institution = institution || undefined;
    }

    const wasPropertyOrVehicle =
      account.type === "real_estate" || account.type === "vehicle";
    const isPropertyOrVehicle =
      type === "real_estate" || type === "vehicle";
    const nextEstimatedValue = estimatedValue.trim();
    const nextPurchaseDate = purchaseDate.trim();
    const nextAddress = address.trim();

    if (isPropertyOrVehicle) {
      if (nextEstimatedValue !== (account.estimatedValue || "")) {
        updateData.estimatedValue = nextEstimatedValue
          ? parseMoneyString(nextEstimatedValue).toFixed(2)
          : null;
      }
      if (nextPurchaseDate !== (account.purchaseDate || "")) {
        updateData.purchaseDate = nextPurchaseDate || null;
      }
      if (type === "real_estate") {
        if (nextAddress !== (account.address || "")) {
          updateData.address = nextAddress || null;
        }
      } else if (account.address) {
        updateData.address = null;
      }
    } else if (wasPropertyOrVehicle) {
      updateData.estimatedValue = null;
      updateData.purchaseDate = null;
      updateData.address = null;
    }

    const hasUpdates = Object.keys(updateData).length > 1;
    if (hasUpdates) {
      await updateAccount.mutateAsync({
        id: account.id,
        data: updateData,
      });
    }

    // Update visibility settings
    if (
      isHidden !== account.isHidden ||
      excludeFromNetWorth !== (account.excludeFromNetWorth || false) ||
      hideTransactions !== (account.hideTransactions || false)
    ) {
      await updateSettings.mutateAsync({
        id: account.id,
        settings: {
          isHidden,
          excludeFromNetWorth,
          hideTransactions,
        },
      });
    }

    onOpenChange(false);
  };

  const handleDelete = async () => {
    await deleteAccount.mutateAsync(account.id);
    onOpenChange(false);
  };

  const handleArchive = async () => {
    await archiveAccount.mutateAsync({
      id: account.id,
      archive: !account.isArchived,
    });
    onOpenChange(false);
  };

  const isSaving =
    updateAccount.isPending ||
    updateSettings.isPending ||
    deleteAccount.isPending ||
    archiveAccount.isPending;

  const hasError =
    updateAccount.isError ||
    updateSettings.isError ||
    deleteAccount.isError ||
    archiveAccount.isError;

  const errorMessage =
    updateAccount.error?.message ||
    updateSettings.error?.message ||
    deleteAccount.error?.message ||
    archiveAccount.error?.message;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Edit Account</DialogTitle>
        </DialogHeader>

        {hasError && (
          <div
            role="alert"
            className="p-3 rounded-md bg-destructive/10 border border-destructive/20 flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-destructive mt-0.5 flex-shrink-0" aria-hidden="true" />
            <div className="text-sm text-destructive">
              <p className="font-medium">Operation failed</p>
              <p className="text-destructive/80">
                {errorMessage || "An unexpected error occurred. Please try again."}
              </p>
            </div>
          </div>
        )}

        <div className="space-y-6 py-4">
          {/* Basic Info */}
          <AccountBasicInfoFields
            name={name}
            onNameChange={setName}
            type={type}
            onTypeChange={setType}
            institution={institution}
            onInstitutionChange={setInstitution}
            estimatedValue={estimatedValue}
            onEstimatedValueChange={setEstimatedValue}
            purchaseDate={purchaseDate}
            onPurchaseDateChange={setPurchaseDate}
            address={address}
            onAddressChange={setAddress}
          />

          <Separator />

          {/* Visibility Settings */}
          <AccountVisibilityFields
            isHidden={isHidden}
            onIsHiddenChange={setIsHidden}
            excludeFromNetWorth={excludeFromNetWorth}
            onExcludeFromNetWorthChange={setExcludeFromNetWorth}
            hideTransactions={hideTransactions}
            onHideTransactionsChange={setHideTransactions}
          />

          <Separator />

          {/* Actions */}
          <AccountActionsSection
            isArchived={account.isArchived}
            isSaving={isSaving}
            isDeleting={deleteAccount.isPending}
            showDeleteConfirm={showDeleteConfirm}
            onShowDeleteConfirmChange={setShowDeleteConfirm}
            onArchive={handleArchive}
            onDelete={handleDelete}
          />
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
          >
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={isSaving || !name.trim()}
          >
            {isSaving ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Saving...
              </>
            ) : (
              "Save Changes"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
