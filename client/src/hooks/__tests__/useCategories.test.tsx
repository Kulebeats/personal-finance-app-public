import { afterEach, describe, expect, it, vi } from "vitest";
import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useForm } from "react-hook-form";
import { Form } from "@/components/ui/form";
import { TransactionAccountCategoryFields } from "@/components/transactions/form/TransactionAccountCategoryFields";
import type { TransactionFormValues } from "@/components/transactions/form/schema";
import { useCategories } from "../useCategories";

afterEach(() => vi.unstubAllGlobals());

describe("category picker response mapping", () => {
  it("maps the supplied groups onto real categories without fabricating missing references", async () => {
    const categories = [
      { id: "salary", name: "Salary", householdId: "home", groupId: "income" },
      { id: "food", name: "Food", householdId: "home", groupId: "expenses" },
      { id: "orphan", name: "Missing group", householdId: "home", groupId: "absent", groupType: "income" },
      { id: "foreign", name: "Foreign group", householdId: "home", groupId: "foreign" },
    ];
    const groups = [
      { id: "income", householdId: "home", name: "Income", type: "income" },
      { id: "expenses", householdId: "home", name: "Living", type: "expenses" },
      { id: "foreign", householdId: "another-home", name: "Private", type: "income" },
    ];
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { categories, groups } }) });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    }
    const { result, unmount } = renderHook(() => useCategories(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.categories.map(({ id, groupName, groupType }) => ({ id, groupName, groupType }))).toEqual([
      { id: "salary", groupName: "Income", groupType: "income" },
      { id: "food", groupName: "Living", groupType: "expenses" },
      { id: "orphan", groupName: null, groupType: null },
      { id: "foreign", groupName: null, groupType: null },
    ]);
    expect(categories[0]).not.toHaveProperty("groupType");
    expect(fetchMock).toHaveBeenCalledOnce();
    unmount();
    client.clear();
  });

  it("lets an expense select a category from either stored expense group type", async () => {
    const groups = [
      { id: "legacy", name: "Legacy housing", type: "expense" },
      { id: "living", name: "Living expenses", type: "expenses" },
      { id: "earnings", name: "Earnings", type: "income" },
      { id: "moves", name: "Money moves", type: "transfers" },
      { id: "other", name: "Other", type: "other" },
    ].map(group => ({ ...group, householdId: "home" }));
    const categories = [
      { id: "rent", name: "Rent", groupId: "legacy" },
      { id: "groceries", name: "Groceries", groupId: "living" },
      { id: "salary", name: "Salary", groupId: "earnings" },
      { id: "savings", name: "Savings move", groupId: "moves" },
      { id: "misc", name: "Miscellaneous", groupId: "other" },
      { id: "orphan", name: "Missing group", groupId: "absent" },
    ].map(category => ({ ...category, householdId: "home" }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, data: { categories, groups } })));

    function Picker() {
      const read = useCategories();
      const form = useForm<TransactionFormValues>({ defaultValues: { type: "expense" } });
      return (
        <Form {...form}>
          <TransactionAccountCategoryFields
            form={form}
            accounts={[]}
            categories={read.data?.categories ?? []}
            type="expense"
            isTransferMode={false}
            isEditMode={false}
            isTransferTransaction={false}
            fromAccountId=""
            isLoading={{ accounts: false, categories: read.isLoading }}
          />
          <output aria-label="Selected category ID">{form.watch("categoryId")}</output>
        </Form>
      );
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const { unmount } = render(<QueryClientProvider client={client}><Picker /></QueryClientProvider>);
    try {
      const picker = () => screen.getByRole("combobox", { name: "Category" });
      await waitFor(() => expect(picker()).toBeEnabled());
      expect(picker()).toHaveTextContent("Select category");
      const user = userEvent.setup();
      await user.click(picker());

      const listbox = within(await screen.findByRole("listbox"));
      expect(listbox.getAllByRole("option").map(option => option.textContent)).toEqual([
        "Uncategorized", "Rent", "Groceries",
      ]);
      await user.click(listbox.getByRole("option", { name: "Rent" }));
      expect(picker()).toHaveTextContent("Rent");
      expect(screen.getByLabelText("Selected category ID")).toHaveTextContent(/^rent$/);
    } finally {
      unmount();
      client.clear();
    }
  });
});
