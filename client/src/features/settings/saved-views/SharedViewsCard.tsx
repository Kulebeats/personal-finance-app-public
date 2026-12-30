/**
 * R05.2 Settings > Members "Shared views": lists the household's named saved
 * views, applies one to the Transactions list, and (owner and admin) creates,
 * edits and deletes them. Replaces the dead "Configure shared views" link.
 */
import { useRef, useState } from "react";
import { useLocation } from "wouter";
import { Filter, Pencil, Plus, Trash2 } from "lucide-react";
import type { SavedViewFilter, SavedViewResponse } from "@shared/saved-views";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useAccounts } from "@/hooks/useAccounts";
import { useCategories } from "@/hooks/useCategories";
import { SavedViewDialog } from "./SavedViewDialog";
import { savedViewUrl } from "./savedViewUrl";
import { useDeleteSavedView, useSaveSavedView, useSavedViews } from "./useSavedViews";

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

  const sharedAccounts = (accounts.data ?? []).filter((account) => !account.isPrivate)
    .map(({ id, name }) => ({ id, name }));
  const categoryOptions = (categories.data && "categories" in categories.data ? categories.data.categories : [])
    .map(({ id, name }) => ({ id, name }));

  const openEditor = (view: SavedViewResponse | null) => {
    setEditing({ id: ++nextDialogId.current, view, error: null });
  };

  // Each opening owns its draft and errors, even when the same view is reopened.
  const updateEditor = (next: typeof editing) => {
    setEditing((current) => current?.id === editing?.id ? next : current);
  };

  const updateDelete = (next: typeof deleting) => {
    setDeleting((current) => current?.id === deleting?.id ? next : current);
  };

  const onSave = async (name: string, filter: SavedViewFilter) => {
    if (!editing || saving.current) return;
    saving.current = true;
    updateEditor({ ...editing, error: null });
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

  const deleteTargetMissing = deleting !== null && views.data?.some(({ id }) => id === deleting.view.id) === false;

  const confirmDelete = async () => {
    if (!deleting || removing.current || deleteTargetMissing) return;
    removing.current = true;
    updateDelete({ ...deleting, error: null });
    try {
      await remove.mutateAsync(deleting.view);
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
          <Button size="sm" variant="outline" onClick={() => openEditor(null)}>
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />New view
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Named filters for the Transactions list. You can't apply a view that uses an account you can't see.
          A view never shows anyone a private account or transaction they cannot already see.
        </p>
        {views.isLoading && <p className="text-sm text-muted-foreground">Loading shared views…</p>}
        {views.error && (
          <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
            Shared views could not be loaded.
            <Button size="sm" variant="link" className="px-0" onClick={() => views.refetch()}>Retry</Button>
          </div>
        )}
        {views.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {canManage ? "No shared views yet. Create one to give every member the same starting filter." : "No shared views yet."}
          </p>
        )}
        <ul className="divide-y divide-border" aria-label="Shared views">
          {views.data?.map((view) => (
            <li key={view.id} className="flex items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{view.name}</div>
                {view.restricted && (
                  <div className="text-xs text-muted-foreground">This view can't be applied.</div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button size="sm" variant="ghost" disabled={view.restricted}
                  aria-label={`Apply ${view.name}`} onClick={() => setLocation(savedViewUrl(view.filter))}>
                  <Filter className="mr-1 h-4 w-4" aria-hidden="true" />Apply
                </Button>
                {canManage && (
                  <>
                    <Button size="icon" variant="ghost" aria-label={`Edit ${view.name}`} disabled={view.restricted}
                      onClick={() => openEditor(view)}>
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button size="icon" variant="ghost" aria-label={`Delete ${view.name}`}
                      onClick={() => setDeleting({ id: ++nextDialogId.current, view, error: null })}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </CardContent>

      {canManage && editing && (
        <SavedViewDialog key={editing.id} onClose={() => updateEditor(null)}
          view={editing.view} accounts={sharedAccounts} categories={categoryOptions}
          error={editing.error} isSaving={save.isPending} onSave={onSave} />
      )}
      <AlertDialog open={deleting !== null} onOpenChange={(open) => { if (!open) updateDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.view.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The view is removed for every member. Transactions are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteTargetMissing && <p role="status" className="text-sm text-muted-foreground">This view is no longer available.</p>}
          {deleting?.error && <p role="alert" className="text-sm text-destructive">{deleting.error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={(event) => { event.preventDefault(); void confirmDelete(); }}
              disabled={remove.isPending || deleteTargetMissing}>
              Delete view
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
