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
import { buildFxRateExpr } from "./fxRateExpr";
import { footToTotal } from "./footing";
import { addToLink, footLinks, nodesFor, OTHER_NODE, parseNodeId, rankTotals, sumTotals } from "./sankeyFooting";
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
  const fxRateExpr = buildFxRateExpr(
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

  // Groups past the cap fold into Other, and groups that net to a refund feed
  // the Refunds link. The expense total is the signed sum of all of them,
  // rounded once, and the parts foot to it.
  const { top, rest } = rankTotals(groupTotals, maxNodes);
  const refunded = rest.filter(([, g]) => g.total.isNegative());
  const footed = footToTotal([
    ...top.map(([, g]) => g.total),
    sumTotals(rest.filter(([, g]) => g.total.isPositive()), currency),
    ...refunded.map(([, g]) => g.total),
  ], currency);
  const other = footed.parts[top.length];
  const totalRefunds = footed.parts.slice(top.length + 1).reduce((sum, part) => sum.subtract(part), Money.zero(currency));
  const totalExpenses = footed.total;

  const incomeNodeId = "synthetic:income";
  const savingsNodeId = "synthetic:savings";
  const savingsNode: SankeyNode = { id: savingsNodeId, label: "Savings", nodeColor: "#2196F3", entityType: "synthetic", entityId: "savings" };
  const nodes: SankeyNode[] = [{ id: incomeNodeId, label: "Income", nodeColor: "#4CAF50", entityType: "synthetic", entityId: "income" }];
  const links: SankeyLink[] = [];

  top.forEach(([groupId, group], index) => {
    const groupNodeId = `categoryGroup:${groupId}`;
    nodes.push({ id: groupNodeId, label: group.name, nodeColor: group.color || "#9E9E9E", entityType: "categoryGroup", entityId: String(groupId) });
    links.push({ source: incomeNodeId, target: groupNodeId, value: footed.parts[index], meta: { entityType: "categoryGroup", entityId: String(groupId) } });
  });
  if (other.isPositive()) {
    nodes.push(OTHER_NODE);
    links.push({ source: incomeNodeId, target: OTHER_NODE.id, value: other, meta: { entityType: "synthetic", entityId: "other" } });
  }

  // Income's outflows foot to income: what it paid before refunds, and the rest saved.
  const savings = totalIncome.subtract(totalExpenses.add(totalRefunds));
  if (includeSavingsNode && savings.isPositive()) {
    nodes.push(savingsNode);
    links.push({ source: incomeNodeId, target: savingsNodeId, value: savings, meta: { entityType: "synthetic", entityId: "savings" } });
  }

  // Refunds route to Savings when that node is shown; otherwise they are
  // implicit in the net expense total.
  if (includeSavingsNode && totalRefunds.isPositive()) {
    const refundsNodeId = "synthetic:refunds";
    nodes.push({ id: refundsNodeId, label: "Refunds", nodeColor: "#8BC34A", entityType: "synthetic", entityId: "refunds" });
    if (!nodes.some((n) => n.id === savingsNodeId)) nodes.push(savingsNode);
    links.push({ source: refundsNodeId, target: savingsNodeId, value: totalRefunds, meta: { entityType: "synthetic", entityId: "refunds" } });
  }

  return { nodes, links, totalIncome, totalExpenses };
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
  const fxRateExpr = buildFxRateExpr(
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
  const nodes = nodesFor(footed.links, (id) => {
    if (id === OTHER_NODE.id) return OTHER_NODE;
    const { kind, entityId } = parseNodeId(id);
    if (kind === "account") {
      const account = accountMap.get(entityId);
      return { id, label: account?.name ?? "Unknown", nodeColor: account?.color || "#607D8B", entityType: "account", entityId };
    }
    const group = groupTotals.get(entityId);
    return { id, label: group?.name ?? "Uncategorized", nodeColor: group?.color || "#9E9E9E", entityType: "categoryGroup", entityId };
  });
  return { nodes, links: footed.links, totalIncome, totalExpenses: footed.total };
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
  const fxRateExpr = buildFxRateExpr(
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
  const nodes = nodesFor(footed.links, (id) => {
    if (id === OTHER_NODE.id) return OTHER_NODE;
    const { kind, entityId } = parseNodeId(id);
    if (kind === "categoryGroup") {
      return { id, label: groupNames.get(entityId) ?? "Uncategorized", nodeColor: "#9E9E9E", entityType: "categoryGroup", entityId };
    }
    const category = categoryTotals.get(entityId);
    return { id, label: category?.name ?? "Uncategorized", nodeColor: category?.color || "#BDBDBD", entityType: "category", entityId };
  });
  return { nodes, links: footed.links, totalIncome, totalExpenses: footed.total };
}
