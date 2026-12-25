import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useArchivedMerchants, useUpdateMerchant } from "@/hooks/use-settings";

/**
 * Merchants switched off by an archive or a merge, read when first shown.
 * Restoring one makes it active again; it moves no transactions.
 */
export function ArchivedMerchantsPanel() {
  const [isOpen, setIsOpen] = useState(false);
  const { data: archived, isLoading, isError, refetch } = useArchivedMerchants(isOpen);
  const updateMerchant = useUpdateMerchant();

  return (
    <div className="mt-4">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((open) => !open)}
      >
        {isOpen ? "Hide archived merchants" : "Show archived merchants"}
      </Button>
      {isOpen && (
        <section aria-label="Archived merchants" className="mt-2 rounded-lg border bg-muted/30 p-4">
          <p className="text-xs text-muted-foreground">
            Restoring a merchant shows it in your list again. To move transactions back after a
            merge, use Undo in Recent merges instead.
          </p>
          {isLoading && <p role="status" className="mt-3 text-sm">Loading archived merchants...</p>}
          {isError && (
            <div role="alert" className="mt-3 flex items-center gap-2 text-sm">
              <span>Could not load archived merchants.</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
                Retry
              </Button>
            </div>
          )}
          {archived?.length === 0 && <p className="mt-3 text-sm">No archived merchants.</p>}
          {archived && archived.length > 0 && (
            <ul className="mt-3 space-y-2">
              {archived.map((merchant) => (
                <li
                  key={merchant.id}
                  className="flex items-center justify-between gap-2 rounded-md bg-background p-2 text-sm"
                >
                  <span>{merchant.name}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={`Restore ${merchant.name}`}
                    onClick={() => updateMerchant.mutate({ id: merchant.id, data: { isActive: true } })}
                    disabled={updateMerchant.isPending}
                  >
                    Restore
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
