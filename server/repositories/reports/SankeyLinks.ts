import { db } from "../../db";
import { sql, and, eq } from "drizzle-orm";
import {
  transactions,
  categories,
  categoryGroups,
  accounts,
  transactionSplits,
} from "@shared/schema";
import { Money } from "../../core/money";
import { moneyFromValue } from "./moneyUtils";
import { buildDatedFlowFxRateExpr } from "./fxRateExpr";
import { footToTotal } from "./footing";
import { addToLink, footLinks, nodesFor, OTHER_NODE, parseNodeId, rankTotals, sumTotals } from "./sankeyFooting";
import { DEFICIT_NODE, fundOutflows, INCOME_NODE, refundsAsSource, REFUNDS_NODE, SAVINGS_NODE, type Outflow } from "./sankeyFlows";
import { allocationAmount, allocationCategoryId, splitAllocationJoin } from "./splitAllocation";
import {
  buildSankeyBaseConditions,
  calculateTotalIncome,
  getExpenseTypeCondition,
  getIncomeTypeCondition,
  type SankeyFilters,
  type SankeyNode,
  type SankeyLink,
  type GroupTotal,
  type CategoryTotal,
} from "./SankeyNodes";

export async function buildIncomeToExpenseGroups(
  filters: SankeyFilters,
  maxNodes: number,
  includeSavingsNode: boolean,
): Promise<{
  nodes: SankeyNode[];
  links: SankeyLink[];
  totalIncome: Money;
  totalExpenses: Money;
}> {
  const baseConditions = buildSankeyBaseConditions(filters);
  const incomeTypeCondition = getIncomeTypeCondition(filters.includeTransfers);
  const expenseTypeCondition = getExpenseTypeCondition(
    filters.includeTransfers,
  );
  const currencyExpr = sql`COALESCE(${transactions.currency}, ${accounts.currency}, ${filters.baseCurrency}::text)`;
  const fxRateExpr = buildDatedFlowFxRateExpr(
    currencyExpr,
    filters.baseCurrency,
    sql`${transactions.date}`, { householdId: filters.householdId },
  );
  const amountBaseExpr = sql<
    string | number | null
  >`${transactions.amount}::numeric * ${fxRateExpr}`;

  const incomeRows = await db
    .select({
      amountBase: amountBaseExpr,
    })
    .from(transactions)
    .leftJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(and(...baseConditions, incomeTypeCondition));

  const expenseRows = await db
    .select({
      groupId: categoryGroups.id,
      groupName: categoryGroups.name,
      groupColor: sql<string | null>`NULL`,
      amountBase: sql<string | number | null>`${allocationAmount}::numeric * ${fxRateExpr}`,
    })
    .from(transactions)
    .leftJoin(accounts, eq(accounts.id, transactions.accountId))
    .leftJoin(transactionSplits, splitAllocationJoin) // NEW-14: one row per split
    .leftJoin(categories, sql`${categories.id} = ${allocationCategoryId}`)
    .leftJoin(categoryGroups, eq(categoryGroups.id, categories.groupId))
    .where(and(...baseConditions, expenseTypeCondition));

  const totalIncome = calculateTotalIncome(incomeRows, filters.baseCurrency);
  const currency = filters.baseCurrency;

  // NEW-34: every allocation counts, signed, so a refund nets within its group.
  const groupTotals = new Map<string, GroupTotal>();
  for (const row of expenseRows) {
    const groupId = row.groupId || "uncategorized";
    const amount = moneyFromValue(row.amountBase, currency);
    const current = groupTotals.get(groupId);
    groupTotals.set(groupId, current
      ? { ...current, total: current.total.add(amount) }
      : { name: row.groupName || "Uncategorized", color: row.groupColor, total: amount });
  }

  // The top groups, then the whole signed remainder past the cap as one Other
  // amount. The expense total is their signed sum, rounded once (Codex B2).
  const { top, rest } = rankTotals(groupTotals, maxNodes);
  const footed = footToTotal([...top.map(([, g]) => g.total), sumTotals(rest, currency)], currency);
  const other = footed.parts[top.length];
  const outflows: Outflow[] = [
    ...top.map(([groupId], index) => ({ target: `categoryGroup:${groupId}`, amount: footed.parts[index],
      meta: { entityType: "categoryGroup", entityId: String(groupId) } })),
    ...(other.isPositive() ? [{ target: OTHER_NODE.id, amount: other, meta: { entityType: "synthetic", entityId: "other" } }] : []),
  ];
  // A net refund in Other is a source that offsets spending first; income
  // funds the rest, so its outflows are the net expenses, then savings.
  const funded = fundOutflows(outflows, { id: INCOME_NODE.id, amount: totalIncome },
    { id: OTHER_NODE.id, amount: other.isNegative() ? other.negated() : Money.zero(currency) });
  const saved = (source: string, value: Money): SankeyLink[] => includeSavingsNode && value.isPositive()
    ? [{ source, target: SAVINGS_NODE.id, value, meta: { entityType: "synthetic", entityId: "savings" } }] : [];
  const links = [...funded.links, ...saved(INCOME_NODE.id, funded.incomeLeft), ...saved(OTHER_NODE.id, funded.refundsLeft)];

  const nodes = [INCOME_NODE, ...nodesFor(links, (id) => {
    const synthetic = [OTHER_NODE, SAVINGS_NODE, DEFICIT_NODE].find((node) => node.id === id);
    if (synthetic) return synthetic;
    const { entityId } = parseNodeId(id);
    const group = groupTotals.get(entityId);
    return { id, label: group?.name ?? "Uncategorized", nodeColor: group?.color || "#9E9E9E", entityType: "categoryGroup", entityId };
  }).filter((node) => node.id !== INCOME_NODE.id)];
  return { nodes, links, totalIncome, totalExpenses: footed.total };
}

export async function buildAccountToExpenseGroups(
  filters: SankeyFilters,
  maxNodes: number,
): Promise<{
  nodes: SankeyNode[];
  links: SankeyLink[];
  totalIncome: Money;
  totalExpenses: Money;
}> {
  const baseConditions = buildSankeyBaseConditions(filters);
  const incomeTypeCondition = getIncomeTypeCondition(filters.includeTransfers);
  const expenseTypeCondition = getExpenseTypeCondition(
    filters.includeTransfers,
  );
  const currencyExpr = sql`COALESCE(${transactions.currency}, ${accounts.currency}, ${filters.baseCurrency}::text)`;
  const fxRateExpr = buildDatedFlowFxRateExpr(
    currencyExpr,
    filters.baseCurrency,
    sql`${transactions.date}`, { householdId: filters.householdId },
  );
  const amountBaseExpr = sql<
    string | number | null
  >`${transactions.amount}::numeric * ${fxRateExpr}`;

  const incomeRows = await db
    .select({
      amountBase: amountBaseExpr,
    })
    .from(transactions)
    .leftJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(and(...baseConditions, incomeTypeCondition));

  const expenseRows = await db
    .select({
      accountId: accounts.id,
      accountName: accounts.name,
      accountColor: accounts.color,
      groupId: categoryGroups.id,
      groupName: categoryGroups.name,
      groupColor: sql<string | null>`NULL`,
      amountBase: sql<string | number | null>`${allocationAmount}::numeric * ${fxRateExpr}`,
    })
    .from(transactions)
    .leftJoin(accounts, eq(accounts.id, transactions.accountId))
    .leftJoin(transactionSplits, splitAllocationJoin) // NEW-14: one row per split
    .leftJoin(categories, sql`${categories.id} = ${allocationCategoryId}`)
    .leftJoin(categoryGroups, eq(categoryGroups.id, categories.groupId))
    .where(and(...baseConditions, expenseTypeCondition));

  const totalIncome = calculateTotalIncome(incomeRows, filters.baseCurrency);
  const currency = filters.baseCurrency;

  const groupTotals = new Map<string, GroupTotal>();
  const accountMap = new Map<string, { name: string; color: string | null }>();
  const linkTotals = new Map<string, Money>();
  for (const row of expenseRows) {
    const accountId = row.accountId || "unknown";
    const groupId = row.groupId || "uncategorized";
    const amount = moneyFromValue(row.amountBase, currency);
    accountMap.set(accountId, { name: row.accountName || "Unknown", color: row.accountColor });
    const current = groupTotals.get(groupId);
    groupTotals.set(groupId, current
      ? { ...current, total: current.total.add(amount) }
      : { name: row.groupName || "Uncategorized", color: row.groupColor, total: amount });
    const linkKey = `${accountId}|${groupId}`;
    linkTotals.set(linkKey, (linkTotals.get(linkKey) ?? Money.zero(currency)).add(amount));
  }

  // NEW-34: allocations to groups past the cap go to each account's Other
  // link, so every allocation counts; the links foot to the signed total.
  const topGroups = new Set(rankTotals(groupTotals, maxNodes).top.map(([groupId]) => groupId));
  const candidates = new Map<string, SankeyLink>();
  for (const [linkKey, value] of linkTotals) {
    const [accountId, groupId] = linkKey.split("|");
    const kept = topGroups.has(groupId);
    addToLink(candidates, {
      source: `account:${accountId}`,
      target: kept ? `categoryGroup:${groupId}` : OTHER_NODE.id,
      value,
      meta: kept ? { entityType: "categoryGroup", entityId: String(groupId) } : { entityType: "synthetic", entityId: "other" },
    });
  }
  const footed = footLinks([...candidates.values()], currency);
  const links = refundsAsSource(footed.links); // a refund on a pair flows from Refunds (Codex B2)
  const nodes = nodesFor(links, (id) => {
    if (id === OTHER_NODE.id || id === REFUNDS_NODE.id) return id === OTHER_NODE.id ? OTHER_NODE : REFUNDS_NODE;
    const { kind, entityId } = parseNodeId(id);
    if (kind === "account") {
      const account = accountMap.get(entityId);
      return { id, label: account?.name ?? "Unknown", nodeColor: account?.color || "#607D8B", entityType: "account", entityId };
    }
    const group = groupTotals.get(entityId);
    return { id, label: group?.name ?? "Uncategorized", nodeColor: group?.color || "#9E9E9E", entityType: "categoryGroup", entityId };
  });
  return { nodes, links, totalIncome, totalExpenses: footed.total };
}

export async function buildIncomeToCategories(
  filters: SankeyFilters,
  maxNodes: number,
): Promise<{
  nodes: SankeyNode[];
  links: SankeyLink[];
  totalIncome: Money;
  totalExpenses: Money;
}> {
  const baseConditions = buildSankeyBaseConditions(filters);
  const incomeTypeCondition = getIncomeTypeCondition(filters.includeTransfers);
  const expenseTypeCondition = getExpenseTypeCondition(
    filters.includeTransfers,
  );
  const currencyExpr = sql`COALESCE(${transactions.currency}, ${accounts.currency}, ${filters.baseCurrency}::text)`;
  const fxRateExpr = buildDatedFlowFxRateExpr(
    currencyExpr,
    filters.baseCurrency,
    sql`${transactions.date}`, { householdId: filters.householdId },
  );
  const amountBaseExpr = sql<
    string | number | null
  >`${transactions.amount}::numeric * ${fxRateExpr}`;

  const incomeRows = await db
    .select({
      amountBase: amountBaseExpr,
    })
    .from(transactions)
    .leftJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(and(...baseConditions, incomeTypeCondition));

  const expenseRows = await db
    .select({
      groupId: sql<string>`COALESCE(${categoryGroups.id}::text, 'uncategorized')`,
      groupName: sql<string>`COALESCE(${categoryGroups.name}, 'Uncategorized')`,
      categoryId: sql<string>`COALESCE(${categories.id}::text, 'uncategorized')`,
      categoryName: sql<string>`COALESCE(${categories.name}, 'Uncategorized')`,
      categoryColor: categories.color,
      amountBase: sql<string | number | null>`${allocationAmount}::numeric * ${fxRateExpr}`,
    })
    .from(transactions)
    .leftJoin(accounts, eq(accounts.id, transactions.accountId))
    .leftJoin(transactionSplits, splitAllocationJoin) // NEW-14: one row per split
    .leftJoin(categories, sql`${categories.id} = ${allocationCategoryId}`)
    .leftJoin(categoryGroups, eq(categoryGroups.id, categories.groupId))
    .where(and(...baseConditions, expenseTypeCondition));

  const totalIncome = calculateTotalIncome(incomeRows, filters.baseCurrency);
  const currency = filters.baseCurrency;

  const categoryTotals = new Map<string, CategoryTotal>();
  const groupNames = new Map<string, string>();
  const linkTotals = new Map<string, Money>();
  for (const row of expenseRows) {
    const groupId = row.groupId || "uncategorized";
    const groupName = row.groupName || "Uncategorized";
    const categoryId = row.categoryId || "uncategorized";
    const amount = moneyFromValue(row.amountBase, currency);
    groupNames.set(groupId, groupName);
    const current = categoryTotals.get(categoryId);
    categoryTotals.set(categoryId, current
      ? { ...current, total: current.total.add(amount) }
      : { name: row.categoryName || "Uncategorized", color: row.categoryColor, groupId, groupName, total: amount });
    const linkKey = `${groupId}|${categoryId}`;
    linkTotals.set(linkKey, (linkTotals.get(linkKey) ?? Money.zero(currency)).add(amount));
  }

  // NEW-34: allocations to categories past the cap go to each group's Other
  // link, so every allocation counts; the links foot to the signed total.
  const topCategories = new Set(rankTotals(categoryTotals, maxNodes).top.map(([categoryId]) => categoryId));
  const candidates = new Map<string, SankeyLink>();
  for (const [linkKey, value] of linkTotals) {
    const [groupId, categoryId] = linkKey.split("|");
    const kept = topCategories.has(categoryId);
    addToLink(candidates, {
      source: `categoryGroup:${groupId}`,
      target: kept ? `category:${categoryId}` : OTHER_NODE.id,
      value,
      meta: kept ? { entityType: "category", entityId: String(categoryId) } : { entityType: "synthetic", entityId: "other" },
    });
  }
  const footed = footLinks([...candidates.values()], currency);
  const links = refundsAsSource(footed.links); // a refund on a pair flows from Refunds (Codex B2)
  const nodes = nodesFor(links, (id) => {
    if (id === OTHER_NODE.id || id === REFUNDS_NODE.id) return id === OTHER_NODE.id ? OTHER_NODE : REFUNDS_NODE;
    const { kind, entityId } = parseNodeId(id);
    if (kind === "categoryGroup") {
      return { id, label: groupNames.get(entityId) ?? "Uncategorized", nodeColor: "#9E9E9E", entityType: "categoryGroup", entityId };
    }
    const category = categoryTotals.get(entityId);
    return { id, label: category?.name ?? "Uncategorized", nodeColor: category?.color || "#BDBDBD", entityType: "category", entityId };
  });
  return { nodes, links, totalIncome, totalExpenses: footed.total };
}
