/**
 * @vitest-environment jsdom
 */
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import CategoriesSection from "../index";

// Mock the use-settings hooks
const mockSeedCategories = vi.fn();
const mockCreateCategory = vi.fn();
const mockUpdateCategory = vi.fn();
const mockUpdateCategoryGroup = vi.fn();
const mockDeleteCategory = vi.fn();
const mockReorderCategories = vi.fn();

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: ({ children, onDragEnd, ...props }: ComponentProps<typeof actual.DndContext>) => (
      <div data-testid="category-sort">
        <actual.DndContext {...props}>{children}</actual.DndContext>
        <button
          type="button"
          onClick={() => onDragEnd?.({
            active: { id: "cat-2" },
            over: { id: "cat-1" },
          } as unknown as Parameters<NonNullable<typeof onDragEnd>>[0])}
        >
          Drop Dining Out on Groceries
        </button>
      </div>
    ),
  };
});

vi.mock("@/hooks/use-settings", () => ({
  useCategories: vi.fn(() => ({
    data: {
      categories: [
        {
          id: "cat-1",
          name: "Groceries",
          groupId: "group-1",
          icon: "shopping-cart",
          color: "#22C55E",
          includeInBudget: true,
          isArchived: false,
        },
        {
          id: "cat-2",
          name: "Dining Out",
          groupId: "group-1",
          icon: "utensils",
          color: "#EF4444",
          includeInBudget: true,
          isArchived: false,
        },
      ],
      groups: [
        {
          id: "group-1",
          name: "Food & Drink",
          type: "expenses",
          budgetMode: "by_category",
          isArchived: false,
        },
        {
          id: "group-2",
          name: "Salary",
          type: "income",
          budgetMode: "by_category",
          isArchived: false,
        },
      ],
    },
    isLoading: false,
    error: null,
  })),
  useCreateCategory: vi.fn(() => ({
    mutateAsync: mockCreateCategory,
    isPending: false,
  })),
  useUpdateCategory: vi.fn(() => ({
    mutateAsync: mockUpdateCategory,
    isPending: false,
  })),
  useDeleteCategory: vi.fn(() => ({
    mutateAsync: mockDeleteCategory,
    isPending: false,
  })),
  useSeedCategories: vi.fn(() => ({
    mutate: mockSeedCategories,
    isPending: false,
  })),
  useCreateCategoryGroup: vi.fn(() => ({
    mutateAsync: vi.fn(),
    isPending: false,
  })),
  useUpdateCategoryGroup: vi.fn(() => ({
    mutateAsync: vi.fn(),
    mutate: mockUpdateCategoryGroup,
    isPending: false,
  })),
  useArchiveCategoryGroup: vi.fn(() => ({
    mutateAsync: vi.fn(),
    isPending: false,
  })),
  useRestoreCategoryGroup: vi.fn(() => ({
    mutateAsync: vi.fn(),
    isPending: false,
  })),
  useReorderCategories: vi.fn(() => ({
    mutate: mockReorderCategories,
    isPending: false,
  })),
}));

// Mock toast
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { useCategories } from "@/hooks/use-settings";
const mockedUseCategories = vi.mocked(useCategories);

const defaultCategoriesData = {
  categories: [
    {
      id: "cat-1",
      name: "Groceries",
      groupId: "group-1",
      icon: "shopping-cart",
      color: "#22C55E",
      includeInBudget: true,
      isArchived: false,
    },
    {
      id: "cat-2",
      name: "Dining Out",
      groupId: "group-1",
      icon: "utensils",
      color: "#EF4444",
      includeInBudget: true,
      isArchived: false,
    },
  ],
  groups: [
    {
      id: "group-1",
      name: "Food & Drink",
      type: "expenses",
      budgetMode: "by_category",
      isArchived: false,
    },
    {
      id: "group-2",
      name: "Salary",
      type: "income",
      budgetMode: "by_category",
      isArchived: false,
    },
  ],
};

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe("CategoriesSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Restore default mock
    mockedUseCategories.mockReturnValue({
      data: defaultCategoriesData,
      isLoading: false,
      error: null,
    } as unknown as ReturnType<typeof useCategories>);
  });

  it("submits the rendered order for the dragged group, including archived rows only when shown", () => {
    const [groceries, dining] = defaultCategoriesData.categories;
    mockedUseCategories.mockReturnValue({
      data: {
        groups: defaultCategoriesData.groups,
        categories: [
          { ...dining, displayOrder: 18 },
          { ...groceries, id: "cat-archived", name: "Old Food", isArchived: true, displayOrder: 10 },
          { ...groceries, displayOrder: 5 },
        ],
      },
      isLoading: false,
      error: null,
    } as unknown as ReturnType<typeof useCategories>);
    render(<CategoriesSection />, { wrapper: createWrapper() });

    const food = screen.getAllByTestId("category-sort").find(node => within(node).queryByText("Groceries"))!;
    const names = () => within(food).getAllByText(/^(Groceries|Old Food|Dining Out)$/).map(node => node.textContent);
    expect(names()).toEqual(["Groceries", "Dining Out"]);
    fireEvent.click(within(food).getByRole("button", { name: "Drop Dining Out on Groceries" }));
    expect(mockReorderCategories).toHaveBeenLastCalledWith({ groupId: "group-1", categoryIds: ["cat-2", "cat-1"] });

    fireEvent.click(screen.getByRole("switch", { name: "Show archived categories" }));
    expect(names()).toEqual(["Groceries", "Old Food", "Dining Out"]);
    fireEvent.click(within(food).getByRole("button", { name: "Drop Dining Out on Groceries" }));
    expect(mockReorderCategories).toHaveBeenLastCalledWith({
      groupId: "group-1", categoryIds: ["cat-2", "cat-1", "cat-archived"],
    });
    expect(mockReorderCategories).toHaveBeenCalledTimes(2);
  });

  it("renders with data loaded", async () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    // Wait for content to appear
    await waitFor(() => {
      expect(screen.getByText("Food & Drink")).toBeInTheDocument();
    });
  });

  it("displays loading skeleton when loading", async () => {
    mockedUseCategories.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as unknown as ReturnType<typeof useCategories>);

    render(<CategoriesSection />, { wrapper: createWrapper() });

    // Should show loading skeleton
    const skeleton = document.querySelector(".animate-pulse");
    expect(skeleton).toBeInTheDocument();
  });

  it("displays info banner about category changes", () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    expect(
      screen.getByText(/changes you make to your groups and categories/i)
    ).toBeInTheDocument();
  });

  // Note: Empty state tests can be flaky due to timing with Suspense/React Query
  // The empty state logic is tested elsewhere, and the component renders correctly
  // with proper data as shown in other tests.

  it("renders categories when data is available", async () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText("Food & Drink")).toBeInTheDocument();
    });

    expect(screen.getByText("Groceries")).toBeInTheDocument();
    expect(screen.getByText("Dining Out")).toBeInTheDocument();
  });

  it("displays expense categories section", () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    // Should show expense type section with Food & Drink group
    expect(screen.getByText("Food & Drink")).toBeInTheDocument();
  });

  it("shows both expense group types and preserves a legacy type when renaming the group", () => {
    const [food, salary] = defaultCategoriesData.groups;
    const legacy = { ...food, id: "group-legacy", name: "Legacy housing", type: "expense", displayOrder: 1 };
    mockedUseCategories.mockReturnValue({
      data: {
        groups: [
          { ...food, displayOrder: 0 },
          { ...salary, displayOrder: 0 },
          legacy,
          { ...legacy, id: "group-archived", name: "Old housing", isArchived: true, displayOrder: 2 },
          { ...legacy, id: "group-transfer", name: "Money moves", type: "transfers" },
          { ...legacy, id: "group-other", name: "Other group", type: "other" },
        ],
        categories: [
          ...defaultCategoriesData.categories,
          { ...defaultCategoriesData.categories[0], id: "cat-rent", name: "Rent", groupId: legacy.id },
        ],
      },
      isLoading: false,
      error: null,
    } as unknown as ReturnType<typeof useCategories>);
    render(<CategoriesSection />, { wrapper: createWrapper() });

    const expenseGroupNames = () => {
      const headings = screen.getAllByRole("heading").map(heading => heading.textContent);
      return headings.slice(headings.indexOf("Expenses") + 1, headings.indexOf("Transfers"));
    };
    expect(expenseGroupNames()).toEqual(["Food & Drink", "Legacy housing"]);
    expect(screen.getByText("Rent")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Salary" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Money moves" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Show archived categories" }));
    expect(expenseGroupNames()).toEqual(["Food & Drink", "Legacy housing", "Old housing"]);
    expect(screen.queryByRole("heading", { name: "Other group" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit Legacy housing group" }));
    const dialog = within(screen.getByRole("dialog", { name: "Edit Group" }));
    expect(dialog.queryByLabelText("Type")).not.toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Housing" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(mockUpdateCategoryGroup).toHaveBeenCalledExactlyOnceWith({
      id: legacy.id,
      data: { name: "Housing", type: "expense", budgetMode: "by_category", rolloverEnabled: false },
    }, { onSuccess: expect.any(Function) });
  });

  it("displays income categories section", () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    // Should show income type section with Salary group
    expect(screen.getByText("Salary")).toBeInTheDocument();
  });

  it("shows archived toggle switch", () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    expect(screen.getByText("Archived hidden")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: /show archived categories/i })
    ).toBeInTheDocument();
  });

  it("toggles archived visibility when switch is clicked", async () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    const archiveToggle = screen.getByRole("switch", {
      name: /show archived categories/i,
    });
    expect(screen.getByText("Archived hidden")).toBeInTheDocument();

    fireEvent.click(archiveToggle);

    await waitFor(() => {
      expect(screen.getByText("Archived visible")).toBeInTheDocument();
    });
  });

  it("has accessible switch with aria-label", () => {
    render(<CategoriesSection />, { wrapper: createWrapper() });

    const archiveToggle = screen.getByRole("switch", {
      name: /show archived categories/i,
    });
    expect(archiveToggle).toHaveAttribute(
      "aria-label",
      "Show archived categories"
    );
  });

  describe("category display", () => {
    it("displays category names", () => {
      render(<CategoriesSection />, { wrapper: createWrapper() });

      expect(screen.getByText("Groceries")).toBeInTheDocument();
      expect(screen.getByText("Dining Out")).toBeInTheDocument();
    });

    it("displays group names", () => {
      render(<CategoriesSection />, { wrapper: createWrapper() });

      expect(screen.getByText("Food & Drink")).toBeInTheDocument();
      expect(screen.getByText("Salary")).toBeInTheDocument();
    });
  });

  describe("type sections", () => {
    it("organizes categories by type", () => {
      render(<CategoriesSection />, { wrapper: createWrapper() });

      // Both types should be visible
      expect(screen.getByText("Food & Drink")).toBeInTheDocument();
      expect(screen.getByText("Salary")).toBeInTheDocument();
    });
  });

  describe("error handling", () => {
    it("renders within error boundary", () => {
      // Component should be wrapped in ErrorBoundary
      render(<CategoriesSection />, { wrapper: createWrapper() });

      // If no error, component renders normally
      expect(screen.getByText("Categories")).toBeInTheDocument();
    });
  });

  describe("dialogs", () => {
    it("initially has category dialog closed", () => {
      render(<CategoriesSection />, { wrapper: createWrapper() });

      // Dialog content should not be visible initially
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });
});
