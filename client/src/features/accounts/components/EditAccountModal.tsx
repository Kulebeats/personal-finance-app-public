/**
 * EditAccountModal Component
 *
 * Modal for editing account properties including visibility toggles.
 */

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { AlertCircle, Loader2 } from "lucide-react";
import {
  accountKeys,
  useUpdateAccount,
  useUpdateAccountSettings,
  useDeleteAccount,
  useArchiveAccount,
} from "@/hooks/useAccounts";
import { accountsApi, type Account, type ApiError } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { accountChanges, draftOf, visibilityChanges, type AccountDraft } from "../accountDraft";
import { AccountBasicInfoFields } from "./form/AccountBasicInfoFields";
import { AccountVisibilityFields } from "./form/AccountVisibilityFields";
import { AccountActionsSection } from "./form/AccountActionsSection";

interface EditAccountModalProps {
  account: Account;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The account is gone, so its own page has nothing left to show. */
  onDeleted: () => void;
}

/** A closed editor keeps nothing: each opening starts from the saved account, with delete unconfirmed. */
export function EditAccountModal({ open, onDeleted, ...props }: EditAccountModalProps) {
  // Held here, not in the dialog, so closing the dialog mid-delete still leaves the page afterwards.
  const deleteAccount = useDeleteAccount();
  if (!open) return null;
  return (
    <EditAccountDialog
      key={props.account.id}
      {...props}
      isDeleting={deleteAccount.isPending}
      onDelete={(onError) => deleteAccount.mutate(props.account.id, { onSuccess: onDeleted, onError })}
    />
  );
}

type EditAccountDialogProps = Omit<EditAccountModalProps, "open" | "onDeleted"> & {
  isDeleting: boolean;
  onDelete: (onError: (error: Error) => void) => void;
};

function EditAccountDialog({ account, onOpenChange, isDeleting, onDelete }: EditAccountDialogProps) {
  // The account as it was read for this edit. A background refresh must not replace what is being typed;
  // its version goes with the save, so a change made elsewhere is refused rather than overwritten.
  const [base, setBase] = useState(account);
  const [draft, setDraft] = useState(() => draftOf(account));
  const [failure, setFailure] = useState<{ message: string; stale: boolean } | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isLoadingLatest, setIsLoadingLatest] = useState(false);
  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const queryClient = useQueryClient();
  const updateAccount = useUpdateAccount();
  const updateSettings = useUpdateAccountSettings();
  const archiveAccount = useArchiveAccount();

  const edit = (change: Partial<AccountDraft>) => setDraft((current) => ({ ...current, ...change }));
  const fail = (error: unknown) => {
    const stale = (error as ApiError | undefined)?.status === 409;
    setFailure({
      stale,
      message: stale
        ? draft.type !== base.type
          ? "The account changed elsewhere, or it already has activity and its type can no longer change."
          : "This account changed elsewhere, so your edits were not saved."
        : userErrorMessage(error, "Your changes could not be saved. Please try again."),
    });
  };
  // A save can outlive this dialog. It must not close one the member has opened since.
  const close = () => { if (isMounted.current) onOpenChange(false); };

  const handleSave = async () => {
    setFailure(null);
    try {
      const changes = accountChanges(base, draft);
      if (Object.keys(changes).length > 0) {
        // The settings below can still fail. A retry then continues from the version just saved.
        setBase(await updateAccount.mutateAsync({ id: base.id, data: { ...changes, updatedAt: base.updatedAt } }));
      }
      const settings = visibilityChanges(base, draft);
      if (Object.keys(settings).length > 0) {
        await updateSettings.mutateAsync({ id: base.id, settings });
      }
      close();
    } catch (error) {
      fail(error);
    }
  };

  const handleArchive = async () => {
    setFailure(null);
    try {
      await archiveAccount.mutateAsync({ id: base.id, archive: !base.isArchived });
      close();
    } catch (error) {
      fail(error);
    }
  };

  const loadLatest = async () => {
    setIsLoadingLatest(true);
    const detail = { queryKey: accountKeys.detail(base.id), exact: true };
    try {
      // Read outside the page's own query. A brief failure there would replace the page, and this edit with it.
      const latest = await accountsApi.get(base.id);
      if (!isMounted.current) return;
      await queryClient.cancelQueries(detail);
      queryClient.setQueryData(detail.queryKey, latest);
      setBase(latest);
      setDraft(draftOf(latest));
      setFailure(null);
    } catch (error) {
      const { status } = error as ApiError;
      // Deleted, or no longer shared with this member: the page must stop showing it.
      if (status === 403 || status === 404) void queryClient.invalidateQueries(detail);
      setFailure({ stale: true, message: userErrorMessage(error, "The latest details could not be loaded. Please try again.") });
    } finally {
      setIsLoadingLatest(false);
    }
  };

  const isSaving = updateAccount.isPending || updateSettings.isPending || archiveAccount.isPending
    || isDeleting || isLoadingLatest;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Edit Account</DialogTitle>
          <DialogDescription>Change this account's details and where it appears.</DialogDescription>
        </DialogHeader>

        {failure && (
          <div
            role="alert"
            className="p-3 rounded-md bg-destructive/10 border border-destructive/20 flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-destructive mt-0.5 flex-shrink-0" aria-hidden="true" />
            <div className="text-sm text-destructive">
              <p className="font-medium">Operation failed</p>
              <p className="text-destructive/80">{failure.message}</p>
              {failure.stale && (
                <Button variant="outline" size="sm" className="mt-2" disabled={isSaving} onClick={() => void loadLatest()}>
                  Load latest details
                </Button>
              )}
            </div>
          </div>
        )}

        {/* A finished save closes this window, so nothing may be typed into it meanwhile. */}
        <fieldset disabled={isSaving} className="min-w-0 space-y-6 py-4">
          {/* Basic Info */}
          <AccountBasicInfoFields
            disabled={isSaving}
            name={draft.name}
            onNameChange={(name) => edit({ name })}
            type={draft.type}
            onTypeChange={(type) => edit({ type })}
            institution={draft.institution}
            onInstitutionChange={(institution) => edit({ institution })}
            estimatedValue={draft.estimatedValue}
            onEstimatedValueChange={(estimatedValue) => edit({ estimatedValue })}
            purchaseDate={draft.purchaseDate}
            onPurchaseDateChange={(purchaseDate) => edit({ purchaseDate })}
            address={draft.address}
            onAddressChange={(address) => edit({ address })}
          />

          <Separator />

          {/* Visibility Settings */}
          <AccountVisibilityFields
            isHidden={draft.isHidden}
            onIsHiddenChange={(isHidden) => edit({ isHidden })}
            excludeFromNetWorth={draft.excludeFromNetWorth}
            onExcludeFromNetWorthChange={(excludeFromNetWorth) => edit({ excludeFromNetWorth })}
            hideTransactions={draft.hideTransactions}
            onHideTransactionsChange={(hideTransactions) => edit({ hideTransactions })}
          />

          <Separator />

          {/* Actions */}
          <AccountActionsSection
            isArchived={base.isArchived}
            isSaving={isSaving}
            isDeleting={isDeleting}
            showDeleteConfirm={showDeleteConfirm}
            onShowDeleteConfirmChange={setShowDeleteConfirm}
            onArchive={() => void handleArchive()}
            onDelete={() => {
              setFailure(null);
              onDelete(fail);
            }}
          />
        </fieldset>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
          >
            Cancel
          </Button>
          <Button
            onClick={() => void handleSave()}
            disabled={isSaving || !draft.name.trim()}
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
