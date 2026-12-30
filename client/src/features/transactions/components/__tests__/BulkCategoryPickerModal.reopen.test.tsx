/**
 * @vitest-environment jsdom
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { BulkCategoryPickerModal } from "../BulkCategoryPickerModal";
import { BulkTagPickerModal } from "../BulkTagPickerModal";

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: { categories: [{ id: "food", name: "Food", groupType: "expenses" }] } }),
}));
vi.mock("@/hooks/useTags", () => ({
  useTags: () => ({ data: [{ id: "work", name: "Work" }] }),
  useCreateTag: () => ({ mutate: vi.fn(), isPending: false }),
}));

it("forgets the last category when it is opened for another selection", async () => {
  const user = userEvent.setup();
  const modal = (open: boolean) => <BulkCategoryPickerModal open={open} onOpenChange={vi.fn()} selectedCount={2} onSubmit={vi.fn()} />;
  const { rerender } = render(modal(true));
  await user.click(screen.getByRole("combobox", { name: "Category" }));
  await user.click(await screen.findByRole("option", { name: "Food" }));
  expect(screen.getByRole("button", { name: "Apply Category" })).toBeEnabled();
  rerender(modal(false));
  rerender(modal(true));
  expect(screen.getByRole("button", { name: "Apply Category" })).toBeDisabled();
});

it("forgets the last tags when it is opened for another selection", async () => {
  const user = userEvent.setup();
  const modal = (open: boolean) => <BulkTagPickerModal open={open} onOpenChange={vi.fn()} selectedCount={2} onSubmit={vi.fn()} />;
  const { rerender } = render(modal(true));
  await user.click(screen.getByRole("checkbox", { name: "Work" }));
  rerender(modal(false));
  rerender(modal(true));
  expect(screen.getByRole("checkbox", { name: "Work" })).not.toBeChecked();
});
