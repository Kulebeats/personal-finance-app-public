/**
 * Seed transactions for server/scripts/seed.ts (synthetic dev data, last
 * 3 months). Moved verbatim from the script; `days` is days before today and
 * `category` is a category name from SEED_CATEGORIES. Inserted in this order.
 */
export function buildSeedTransactions(mainAccountId: string, creditCardId: string) {
  return [
    // This month - Income
    {
      days: 1,
      name: "Monthly Salary",
      amount: "15000.00",
      type: "income" as const,
      category: "Salary",
      accountId: mainAccountId,
    },
    {
      days: 5,
      name: "Freelance Project",
      amount: "2500.00",
      type: "income" as const,
      category: "Freelance",
      accountId: mainAccountId,
    },

    // This month - Expenses
    {
      days: 2,
      name: "Shoprite Groceries",
      amount: "850.00",
      type: "expense" as const,
      category: "Groceries",
      accountId: mainAccountId,
    },
    {
      days: 3,
      name: "Fuel",
      amount: "350.00",
      type: "expense" as const,
      category: "Transport",
      accountId: mainAccountId,
    },
    {
      days: 4,
      name: "ZESCO Bill",
      amount: "480.00",
      type: "expense" as const,
      category: "Utilities",
      accountId: mainAccountId,
    },
    {
      days: 6,
      name: "Netflix",
      amount: "45.00",
      type: "expense" as const,
      category: "Entertainment",
      accountId: creditCardId,
    },
    {
      days: 7,
      name: "Dinner at Rhapsody's",
      amount: "320.00",
      type: "expense" as const,
      category: "Dining Out",
      accountId: creditCardId,
    },
    {
      days: 8,
      name: "Game Store",
      amount: "180.00",
      type: "expense" as const,
      category: "Shopping",
      accountId: creditCardId,
    },

    // Last month
    {
      days: 32,
      name: "Monthly Salary",
      amount: "15000.00",
      type: "income" as const,
      category: "Salary",
      accountId: mainAccountId,
    },
    {
      days: 35,
      name: "Pick n Pay",
      amount: "720.00",
      type: "expense" as const,
      category: "Groceries",
      accountId: mainAccountId,
    },
    {
      days: 36,
      name: "Fuel",
      amount: "400.00",
      type: "expense" as const,
      category: "Transport",
      accountId: mainAccountId,
    },
    {
      days: 38,
      name: "ZESCO Bill",
      amount: "520.00",
      type: "expense" as const,
      category: "Utilities",
      accountId: mainAccountId,
    },
    {
      days: 40,
      name: "Pharmacy",
      amount: "150.00",
      type: "expense" as const,
      category: "Healthcare",
      accountId: mainAccountId,
    },
    {
      days: 42,
      name: "Spotify",
      amount: "25.00",
      type: "expense" as const,
      category: "Entertainment",
      accountId: creditCardId,
    },

    // Two months ago
    {
      days: 62,
      name: "Monthly Salary",
      amount: "15000.00",
      type: "income" as const,
      category: "Salary",
      accountId: mainAccountId,
    },
    {
      days: 65,
      name: "Groceries",
      amount: "680.00",
      type: "expense" as const,
      category: "Groceries",
      accountId: mainAccountId,
    },
    {
      days: 68,
      name: "Water Bill",
      amount: "180.00",
      type: "expense" as const,
      category: "Utilities",
      accountId: mainAccountId,
    },
    {
      days: 70,
      name: "Cinema",
      amount: "120.00",
      type: "expense" as const,
      category: "Entertainment",
      accountId: mainAccountId,
    },
  ];
}
