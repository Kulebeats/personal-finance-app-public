/**
 * R05.2 Settings > Members "Shared views": lists the household's named saved
 * views, applies one to the Transactions list, and (owner and admin) creates,
 * edits and deletes them. Replaces the dead "Configure shared views" link.
 */
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Filter, Pencil, Plus, Trash2 } from "lucide-react";
import type { SavedViewFilter, SavedViewResponse } from "@shared/saved-views";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { useAccounts } from "@/hooks/useAccounts";
import { useCategories } from "@/hooks/useCategories";
import { SavedViewDialog } from "./SavedViewDialog";
import { savedViewUrl } from "./savedViewUrl";
import { savedViewsKey, useDeleteSavedView, useSaveSavedView, useSavedViews } from "./useSavedViews";

interface SharedViewsCardProps {
  canManage: boolean;
}

interface ViewDialog<View> {
  id: number;
  view: View;
  error: string | null;
}

export function SharedViewsCard({ canManage }: SharedViewsCardProps) {
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const views = useSavedViews();
  const accounts = useAccounts(undefined, canManage);
  const categories = useCategories();
  const save = useSaveSavedView();
  const remove = useDeleteSavedView();
  const [editing, setEditing] = useState<ViewDialog<SavedViewResponse | null> | null>(null);
  const [deleting, setDeleting] = useState<ViewDialog<SavedViewResponse> | null>(null);
  const nextDialogId = useRef(0);
  const saving = useRef(false);
  const removing = useRef(false);
  const activeDeleteId = useRef<number | null>(null);

  const dismissDelete = useCallback(() => {
    activeDeleteId.current = null;
    setDeleting(null);
  }, []);
  const subscribeOnline = useCallback((notify: () => void) => subscribeHouseholdConnectivity((connected) => {
    // Retire the confirmation even if React batches a disconnect and reconnect.
    if (!connected && activeDeleteId.current !== null) dismissDelete();
    notify();
  }), [dismissDelete]);
  const online = useSyncExternalStore(subscribeOnline, isHouseholdActionOnline, isHouseholdActionOnline);

  const paused = views.fetchStatus === "paused";
  const fetching = views.fetchStatus === "fetching";
  const listFailed = views.isError || (views.isPending && views.errorUpdateCount > 0);
  const visibleViews = online && !listFailed && views.fetchStatus === "idle" ? views.data : undefined;

  useLayoutEffect(() => {
    if (!canManage) setEditing(null);
    if ((!canManage || listFailed || paused) && activeDeleteId.current !== null) dismissDelete();
  }, [canManage, listFailed, paused, dismissDelete]);

  const retryRead = () => {
    if (isHouseholdActionOnline() && !fetching) void views.refetch({ cancelRefetch: false });
  };

  const sharedAccounts = (accounts.data ?? []).filter((account) => !account.isPrivate)
    .map(({ id, name }) => ({ id, name }));
  const categoryOptions = (categories.data && "categories" in categories.data ? categories.data.categories : [])
    .map(({ id, name }) => ({ id, name }));

  // Query observers can render after the cache changes. Check the current row before acting.
  const readCurrentView = (observed: SavedViewResponse) => {
    if (!isHouseholdActionOnline()) return;
    const state = queryClient.getQueryState<SavedViewResponse[]>(savedViewsKey);
    if (state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated) return;
    return state.data?.find(({ id, version }) => id === observed.id && version === observed.version);
  };

  const openEditor = (view: SavedViewResponse | null) => {
    if (!canManage || !isHouseholdActionOnline()) return;
    const current = view && readCurrentView(view);
    if (view && (!current || current.restricted)) return;
    setEditing({ id: ++nextDialogId.current, view: current ?? null, error: null });
  };

  // Each opening owns its draft and errors, even when the same view is reopened.
  const updateEditor = (next: typeof editing) => {
    setEditing((current) => current?.id === editing?.id ? next : current);
  };

  const updateDelete = (next: typeof deleting) => {
    if (!next && activeDeleteId.current === deleting?.id) activeDeleteId.current = null;
    setDeleting((current) => current?.id === deleting?.id ? next : current);
  };

  const editTarget = visibleViews?.find((view) => view.id === editing?.view?.id);
  const saveBlockedReason = !online ? "Connect to the internet to save this view."
    : editing?.view && !visibleViews ? "Reload shared views before saving this edit."
    : editing?.view && (!editTarget || editTarget.restricted) ? "This view is no longer available to edit."
    : null;

  const onSave = async (name: string, filter: SavedViewFilter) => {
    if (!editing || saving.current || !canManage || saveBlockedReason || !isHouseholdActionOnline()) return;
    if (editing.view) {
      const current = editTarget && readCurrentView(editTarget);
      if (!current || current.restricted) return;
    }
    saving.current = true;
    updateEditor({ ...editing, error: null });
    // Keep the draft's original version for the server's conflict check.
    const { view } = editing;
    try {
      await save.mutateAsync(view
        ? { mode: "update", id: view.id, input: { name, filter, version: view.version } }
        : { mode: "create", input: { name, filter } });
      updateEditor(null);
    } catch (error) {
      updateEditor({ ...editing, error: error instanceof Error ? error.message : "The view could not be saved. Please retry." });
    } finally {
      saving.current = false;
    }
  };

  const openDelete = (view: SavedViewResponse) => {
    if (!canManage) return;
    const current = readCurrentView(view);
    if (!current) return;
    const id = ++nextDialogId.current;
    activeDeleteId.current = id;
    setDeleting({ id, view: current, error: null });
  };

  const deleteTarget = visibleViews?.find(({ id }) => id === deleting?.view.id);
  const deleteTargetMissing = deleting !== null && visibleViews !== undefined && deleteTarget === undefined;
  const deleteTargetChanged = deleteTarget !== undefined && deleteTarget.version !== deleting?.view.version;

  const confirmDelete = async () => {
    if (!canManage || !deleting || activeDeleteId.current !== deleting.id || removing.current) return;
    const current = readCurrentView(deleting.view);
    if (!current) return;
    removing.current = true;
    updateDelete({ ...deleting, error: null });
    try {
      await remove.mutateAsync(current);
      updateDelete(null);
    } catch (error) {
      updateDelete({ ...deleting, error: error instanceof Error ? error.message : "The view could not be deleted. Please retry." });
    } finally {
      removing.current = false;
    }
  };

  return (
    <Card className="border-border shadow-sm">
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <CardTitle className="text-base font-semibold">Shared views</CardTitle>
        {canManage && (
          <Button size="sm" variant="outline" disabled={!online} onClick={() => openEditor(null)}>
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />New view
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Named filters for the Transactions list. You can't apply a view that uses an account you can't see.
          A view never shows anyone a private account or transaction they cannot already see.
        </p>
        {(!online || paused) && (
          <p role="status" className="text-sm text-muted-foreground">
            {online ? "Waiting to load shared views…" : "Connect to the internet to load shared views."}
          </p>
        )}
        {listFailed && (
          <div className="flex items-center gap-2 text-sm text-destructive">
            <span role="alert">Shared views could not be loaded.</span>
            <Button size="sm" variant="link" className="px-0" disabled={!online || fetching} onClick={retryRead}>Retry</Button>
          </div>
        )}
        {online && !paused && !listFailed && !visibleViews && (
          <p role="status" className="text-sm text-muted-foreground">Loading shared views…</p>
        )}
        {visibleViews?.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {canManage ? "No shared views yet. Create one to give every member the same starting filter." : "No shared views yet."}
          </p>
        )}
        {visibleViews && visibleViews.length > 0 && <ul className="divide-y divide-border" aria-label="Shared views">
          {visibleViews.map((view) => (
            <li key={view.id} className="flex items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{view.name}</div>
                {view.restricted && (
                  <div className="text-xs text-muted-foreground">This view can't be applied.</div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button size="sm" variant="ghost" disabled={view.restricted}
                  aria-label={`Apply ${view.name}`} onClick={() => {
                    const current = readCurrentView(view);
                    if (current && !current.restricted) setLocation(savedViewUrl(current.filter));
                  }}>
                  <Filter className="mr-1 h-4 w-4" aria-hidden="true" />Apply
                </Button>
                {canManage && (
                  <>
                    <Button size="icon" variant="ghost" aria-label={`Edit ${view.name}`} disabled={view.restricted}
                      onClick={() => openEditor(view)}>
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button size="icon" variant="ghost" aria-label={`Delete ${view.name}`}
                      onClick={() => openDelete(view)}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>}
      </CardContent>

      {canManage && editing && (
        <SavedViewDialog key={editing.id} onClose={() => updateEditor(null)}
          view={editing.view} accounts={sharedAccounts} categories={categoryOptions}
          error={editing.error} isSaving={save.isPending} saveBlockedReason={saveBlockedReason}
          onRetryRead={editing.view && listFailed && online && !fetching ? retryRead : undefined} onSave={onSave} />
      )}
      <AlertDialog open={deleting !== null && canManage && online && !listFailed && !paused}
        onOpenChange={(open) => { if (!open) dismissDelete(); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.view.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The view is removed for every member. Transactions are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteTargetMissing && <p role="status" className="text-sm text-muted-foreground">This view is no longer available.</p>}
          {deleteTargetChanged && <p role="status" className="text-sm text-muted-foreground">This view changed. Reopen the confirmation to review it.</p>}
          {deleting?.error && <p role="alert" className="text-sm text-destructive">{deleting.error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={(event) => { event.preventDefault(); void confirmDelete(); }}
              disabled={remove.isPending || !deleteTarget || deleteTargetChanged}>
              Delete view
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
