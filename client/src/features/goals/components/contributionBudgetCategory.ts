import type { Category, CategoryGroup } from "@/hooks/useCategories";

/** The category a budgeted contribution is filed under: one in a savings or investment group, a goal's by preference. */
export function contributionBudgetCategory(
  data: { categories: Category[]; groups: CategoryGroup[] } | undefined,
): Category | null {
  if (!data) return null;
  const groupById = new Map(data.groups.map((group) => [group.id, group]));
  const savingsCategories = data.categories.filter((category) => {
    if (!category.groupId || category.isArchived) return false;
    const group = groupById.get(category.groupId);
    if (!group || group.isArchived) return false;
    if (group.type !== "expenses" && group.type !== "expense") return false;
    const groupName = group.name.toLowerCase();
    return groupName.includes("savings") || groupName.includes("investment");
  });
  return savingsCategories.find((category) => category.name.toLowerCase().includes("goal"))
    ?? savingsCategories[0] ?? null;
}
