/**
 * @vitest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import CategoriesSection from "../index";

type Save = { variables: unknown; onSuccess?: () => void };

const state = vi.hoisted(() => ({ saves: [] as Save[], isPending: false }));

vi.mock("@/hooks/use-settings", () => {
  const save = () => ({
    mutate: (variables: unknown, options?: { onSuccess?: () => void }) => {
      state.saves.push({ variables, onSuccess: options?.onSuccess });
    },
    isPending: state.isPending,
  });
  const idle = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useCategories: () => ({
      data: {
        groups: [{ id: "group-1", name: "Food", type: "expenses", budgetMode: "by_category", isArchived: false, displayOrder: 0 }],
        categories: [{ id: "cat-1", name: "Groceries", groupId: "group-1", color: "#22C55E", includeInBudget: true, isArchived: false, displayOrder: 0 }],
      },
      isLoading: false,
    }),
    useCreateCategory: save, useUpdateCategory: save, useCreateCategoryGroup: save, useUpdateCategoryGroup: save,
    useDeleteCategory: idle, useSeedCategories: idle, useReorderCategories: idle,
    useArchiveCategoryGroup: idle, useRestoreCategoryGroup: idle,
  };
});

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const nameField = () => within(screen.getByRole("dialog")).getByLabelText("Name");
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const openers = {
  category: () => fireEvent.click(button("Create Category")),
  "category edit": () => fireEvent.click(button("Edit Groceries category")),
  group: () => fireEvent.click(screen.getAllByRole("button", { name: "Create group" })[1]),
  "group edit": () => fireEvent.click(button("Edit Food group")),
};
const KINDS = Object.keys(openers) as (keyof typeof openers)[];

beforeEach(() => {
  state.saves = [];
  state.isPending = false;
});

it.each(KINDS)("keeps the typed %s until its save succeeds", (kind) => {
  render(<CategoriesSection />);
  openers[kind]();
  type("Market");
  fireEvent.click(button("Save"));

  expect(state.saves).toMatchObject([{ variables: expect.anything() }]);
  expect(JSON.stringify(state.saves[0].variables)).toContain('"name":"Market"');
  // A refused save never calls back, so the draft is still here to correct.
  expect(nameField()).toHaveValue("Market");

  act(() => state.saves[0].onSuccess?.());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(KINDS)("says what is missing instead of ignoring an empty %s", (kind) => {
  render(<CategoriesSection />);
  openers[kind]();
  type("  ");
  fireEvent.click(button("Save"));

  expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent(/^Enter a (category|group) name\.$/);
  expect(nameField()).toHaveAttribute("aria-invalid", "true");
  expect(state.saves).toEqual([]);
  type("Market");
  expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
});

it("leaves a newer form open when an earlier save finishes", () => {
  render(<CategoriesSection />);
  openers.category();
  type("Market");
  fireEvent.click(button("Save"));
  fireEvent.click(button("Cancel"));
  openers["category edit"]();
  act(() => state.saves[0].onSuccess?.());
  expect(nameField()).toHaveValue("Groceries");
});

it("cannot send the same save twice while it is running", () => {
  state.isPending = true;
  render(<CategoriesSection />);
  openers.category();
  type("Market");
  expect(button("Saving...")).toBeDisabled();
});
