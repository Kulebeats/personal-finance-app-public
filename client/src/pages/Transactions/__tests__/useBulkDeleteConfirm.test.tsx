/**
 * @vitest-environment jsdom
 *
 * NEW-37: bulk delete on the Transactions page (toolbar button and keyboard
 * shortcut) asks through the app's AlertDialog, never the browser's native
 * confirm box. Confirm requests deletion for the selected IDs once; Cancel sends nothing.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useKeyboardShortcuts } from "@/features/transactions/hooks/useKeyboardShortcuts";
import { useBulkDeleteConfirm } from "../useBulkDeleteConfirm";

afterEach(() => vi.restoreAllMocks());

function Harness({ ids, onDelete }: { ids: Set<string>; onDelete: (ids: ReadonlySet<string>) => void }) {
  const bulkDelete = useBulkDeleteConfirm(ids, onDelete);
  useKeyboardShortcuts({ onDelete: bulkDelete.request });
  return (
    <>
      <button type="button" onClick={bulkDelete.request}>Delete selected</button>
      {bulkDelete.dialog}
    </>
  );
}

function arrange(ids: string[]) {
  const onDelete = vi.fn();
  const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<Harness ids={new Set(ids)} onDelete={onDelete} />);
  return { onDelete, nativeConfirm, user: userEvent.setup() };
}

describe("useBulkDeleteConfirm", () => {
  it("asks in the dialog and deletes the selected ids once on confirm", async () => {
    const { onDelete, nativeConfirm, user } = arrange(["t1", "t2"]);

    await user.click(screen.getByRole("button", { name: "Delete selected" }));
    const dialog = await screen.findByRole("alertdialog", { name: /delete 2 transactions\?/i });
    expect(within(dialog).getByText(/cannot be undone/i)).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: /^delete 2 transactions$/i }));

    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith(new Set(["t1", "t2"]));
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it("keeps the confirmed IDs when the selection changes and Delete is pressed again", async () => {
    const onDelete = vi.fn();
    const user = userEvent.setup();
    const originalSelection = new Set(["original-1", "original-2"]);
    const { rerender } = render(<Harness ids={originalSelection} onDelete={onDelete} />);

    await user.click(screen.getByRole("button", { name: "Delete selected" }));
    await screen.findByRole("alertdialog", { name: "Delete 2 transactions?" });
    rerender(<Harness ids={new Set(["replacement-1", "replacement-2"])} onDelete={onDelete} />);
    await user.keyboard("{Delete}");
    expect(onDelete).not.toHaveBeenCalled();

    const dialog = screen.getByRole("alertdialog", { name: "Delete 2 transactions?" });
    await user.click(within(dialog).getByRole("button", { name: "Delete 2 transactions" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(originalSelection);
    expect(onDelete.mock.calls[0]?.[0]).toBe(originalSelection);
  });

  it("Cancel deletes nothing", async () => {
    const { onDelete, nativeConfirm, user } = arrange(["t1"]);

    await user.click(screen.getByRole("button", { name: "Delete selected" }));
    const dialog = await screen.findByRole("alertdialog", { name: /delete 1 transaction\?/i });
    await user.click(within(dialog).getByRole("button", { name: /cancel/i }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(onDelete).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it("Escape cancels and returns focus to the trigger", async () => {
    const { onDelete, user } = arrange(["t1", "t2"]);
    const trigger = screen.getByRole("button", { name: "Delete selected" });

    await user.click(trigger);
    await screen.findByRole("alertdialog");
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(onDelete).not.toHaveBeenCalled();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("opens nothing when no transaction is selected", async () => {
    const { user } = arrange([]);

    await user.click(screen.getByRole("button", { name: "Delete selected" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});
