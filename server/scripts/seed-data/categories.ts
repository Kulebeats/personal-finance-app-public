/**
 * Seed categories for server/scripts/seed.ts (synthetic dev data).
 * Moved verbatim from the script; inserted in this order.
 */
export const SEED_CATEGORIES = [
  { name: "Salary", type: "income" as const, color: "#10B981", icon: "💰" },
  {
    name: "Freelance",
    type: "income" as const,
    color: "#6366F1",
    icon: "💻",
  },
  {
    name: "Groceries",
    type: "expense" as const,
    color: "#F97316",
    icon: "🛒",
  },
  {
    name: "Transport",
    type: "expense" as const,
    color: "#3B82F6",
    icon: "🚗",
  },
  {
    name: "Utilities",
    type: "expense" as const,
    color: "#14B8A6",
    icon: "💡",
  },
  {
    name: "Entertainment",
    type: "expense" as const,
    color: "#EC4899",
    icon: "🎬",
  },
  {
    name: "Dining Out",
    type: "expense" as const,
    color: "#F59E0B",
    icon: "🍔",
  },
  {
    name: "Shopping",
    type: "expense" as const,
    color: "#8B5CF6",
    icon: "🛍️",
  },
  {
    name: "Healthcare",
    type: "expense" as const,
    color: "#EF4444",
    icon: "🏥",
  },
  {
    name: "Education",
    type: "expense" as const,
    color: "#06B6D4",
    icon: "📚",
  },
];
