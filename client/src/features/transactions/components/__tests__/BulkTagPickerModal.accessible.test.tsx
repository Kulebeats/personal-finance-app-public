import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { BulkTagPickerModal } from "../BulkTagPickerModal";

const { mutate } = vi.hoisted(() => ({ mutate: vi.fn() }));

vi.mock("@/hooks/useTags", () => ({
  useTags: () => ({ data: [] }),
  useCreateTag: () => ({ mutate, isPending: false }),
}));

it("names the create tag action and sends the trimmed name once", () => {
  const onSubmit = vi.fn();
  render(<BulkTagPickerModal open onOpenChange={vi.fn()} selectedCount={2} onSubmit={onSubmit} />);
  const dialog = within(screen.getByRole("dialog", { name: "Bulk Add Tags" }));
  const newTagInput = dialog.getByPlaceholderText("Create new tag...");
  const createAction = within(newTagInput.parentElement!).getByRole("button");
  expect(createAction).toBeDisabled();

  const createTag = dialog.getByRole("button", { name: "Create tag" });
  expect(createTag).toBe(createAction);
  fireEvent.change(newTagInput, { target: { value: "   " } });
  expect(createTag).toBeDisabled();
  fireEvent.click(createTag);
  expect(mutate).not.toHaveBeenCalled();

  fireEvent.change(newTagInput, { target: { value: "  Chores  " } });
  expect(createTag).toBeEnabled();
  fireEvent.click(createTag);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(mutate).toHaveBeenCalledWith({ name: "Chores" }, { onSuccess: expect.any(Function) });
  expect(onSubmit).not.toHaveBeenCalled();
});
