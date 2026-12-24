/**
 * NEW-34 (Codex B2): every Sankey flow is a positive magnitude, and the graph
 * still foots to the signed totals.
 *
 * - The signed remainder past the cap is one Other amount, of either sign. A
 *   net refund there is a source that first offsets spending.
 * - Income sends out only what it funds: net spending, then savings.
 * - In the account and category modes a refund on a pair is a link from the
 *   Refunds source, never a negative link.
 * - The breakdown reads its rows and its total in one statement, so they share
 *   a snapshot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ db: { select: vi.fn(), execute: vi.fn(), transaction: vi.fn() } }));

import { db } from "../../../db";
import {
  buildAccountToExpenseGroups,
  buildIncomeToCategories,
  buildIncomeToExpenseGroups,
  type SankeyFilters,
  type SankeyLink,
} from "../SankeyHelpers";
import { CompositeReportRepository } from "../CompositeReportRepository";
import { SpendingReportRepository } from "../SpendingReportRepository";

const filters: SankeyFilters = {
  householdId: "household-1", from: "2026-10-01", to: "2026-10-31", baseCurrency: "ZMW",
  scope: "household", includePending: false, includeTransfers: false,
};

function rows(data: readonly object[]) {
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "leftJoin", "innerJoin", "where", "groupBy", "orderBy", "limit"]) chain[step] = () => chain;
  chain.then = (resolve: (value: readonly object[]) => unknown) => Promise.resolve(data).then(resolve);
  return chain;
}

function selectReturns(...results: readonly (readonly object[])[]) {
  for (const result of results) vi.mocked(db.select).mockReturnValueOnce(rows(result) as never);
}

const group = (groupId: string, amountBase: string) => ({ groupId, groupName: groupId, groupColor: null, amountBase });
const sum = (links: readonly SankeyLink[]) => links.reduce((total, link) => total + Number(link.value.toString()) * 100, 0) / 100;
const from = (links: readonly SankeyLink[], source: string) => sum(links.filter((link) => link.source === source));
const into = (links: readonly SankeyLink[], target: string) => sum(links.filter((link) => link.target === target));
const values = (links: readonly SankeyLink[]) => links.map((link) => link.value.toString());

describe("income to groups: the signed remainder and refunds", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a net refund past the cap offsets spending, so Income sends out the net expenses", async () => {
    selectReturns([{ amountBase: "1000" }], [group("rent", "100"), group("returns", "-25")]);

    const { links, totalExpenses } = await buildIncomeToExpenseGroups(filters, 1, false);

    expect(totalExpenses.toString()).toBe("75.00");
    expect(from(links, "synthetic:income")).toBe(75);
    expect(into(links, "categoryGroup:rent")).toBe(100);
    expect(values(links).every((value) => !value.startsWith("-"))).toBe(true);
  });

  it("Other is the whole signed remainder past the cap", async () => {
    selectReturns([{ amountBase: "1000" }], [group("rent", "100"), group("food", "90"), group("returns", "-25")]);

    const { links, totalExpenses } = await buildIncomeToExpenseGroups(filters, 1, false);

    expect(totalExpenses.toString()).toBe("165.00");
    expect(into(links, "synthetic:other")).toBe(65);
    expect(from(links, "synthetic:income")).toBe(165);
  });

  it("Income sends out no more than it has; savings receive only income less net expenses", async () => {
    selectReturns([{ amountBase: "100" }], [group("living", "120"), group("refund", "-30")]);

    const { links, totalExpenses } = await buildIncomeToExpenseGroups(filters, 5, true);

    expect(totalExpenses.toString()).toBe("90.00");
    expect(from(links, "synthetic:income")).toBe(100);
    expect(into(links, "synthetic:savings")).toBe(10);
    expect(into(links, "categoryGroup:living")).toBe(120);
  });

  it("a deficit is its own source: Income sends out only income, and Deficit funds the rest", async () => {
    selectReturns([{ amountBase: "100" }], [group("living", "150"), group("refund", "-30")]);

    const { links, nodes, totalExpenses } = await buildIncomeToExpenseGroups(filters, 5, true);

    expect(totalExpenses.toString()).toBe("120.00");
    expect(from(links, "synthetic:income")).toBe(100);
    expect(from(links, "synthetic:deficit")).toBe(20);
    expect(into(links, "categoryGroup:living")).toBe(150);
    expect(into(links, "synthetic:savings")).toBe(0);
    expect(nodes.find((node) => node.id === "synthetic:deficit")?.label).toBe("Deficit");
  });

  it("with no income, Deficit funds all the net spending", async () => {
    selectReturns([], [group("living", "40")]);

    const { links } = await buildIncomeToExpenseGroups(filters, 5, true);

    expect([from(links, "synthetic:income"), from(links, "synthetic:deficit")]).toEqual([0, 40]);
  });
});

describe("account and category modes: refunds are positive links from a Refunds source", () => {
  beforeEach(() => vi.clearAllMocks());

  it("account to groups", async () => {
    selectReturns([{ amountBase: "1000" }], [
      { accountId: "card", accountName: "Card", accountColor: null, ...group("rent", "100") },
      { accountId: "card", accountName: "Card", accountColor: null, ...group("returns", "-25") },
    ]);

    const { links, nodes, totalExpenses } = await buildAccountToExpenseGroups(filters, 10);

    expect(totalExpenses.toString()).toBe("75.00");
    expect(values(links).every((value) => !value.startsWith("-"))).toBe(true);
    expect(from(links, "synthetic:refunds")).toBe(25);
    expect(sum(links.filter((link) => link.source !== "synthetic:refunds")) - from(links, "synthetic:refunds")).toBe(75);
    expect(nodes.find((node) => node.id === "synthetic:refunds")?.label).toBe("Refunds");
  });

  it("groups to categories", async () => {
    selectReturns([{ amountBase: "1000" }], [
      { groupId: "home", groupName: "Home", categoryId: "rent", categoryName: "Rent", categoryColor: null, amountBase: "100" },
      { groupId: "home", groupName: "Home", categoryId: "returns", categoryName: "Returns", categoryColor: null, amountBase: "-25" },
    ]);

    const { links, totalExpenses } = await buildIncomeToCategories(filters, 10);

    expect(totalExpenses.toString()).toBe("75.00");
    expect(values(links).every((value) => !value.startsWith("-"))).toBe(true);
    expect(from(links, "synthetic:refunds")).toBe(25);
  });
});

type ReportInternals = { getHouseholdCurrency: () => Promise<string>; assertFxRatesAvailable: () => Promise<void> };

describe("Codex #57 notes: no link is drawn with a negative or zero width, and Income never shows more than income", () => {
  beforeEach(() => vi.clearAllMocks());
  const positive = (links: readonly SankeyLink[]) => links.every((link) => link.value.isPositive());

  it("a refund-only period draws only positive links, in every mode", async () => {
    selectReturns([{ amountBase: "1000" }], [group("returns", "-25")]);
    const income = await buildIncomeToExpenseGroups(filters, 5, true);
    selectReturns([{ amountBase: "1000" }], [{ accountId: "card", accountName: "Card", accountColor: null, ...group("returns", "-25") }]);
    const account = await buildAccountToExpenseGroups(filters, 10);
    selectReturns([{ amountBase: "1000" }], [
      { groupId: "home", groupName: "Home", categoryId: "returns", categoryName: "Returns", categoryColor: null, amountBase: "-25" },
    ]);
    const category = await buildIncomeToCategories(filters, 10);

    expect([income, account, category].map((result) => result.totalExpenses.toString())).toEqual(["-25.00", "-25.00", "-25.00"]);
    expect([income, account, category].map((result) => positive(result.links))).toEqual([true, true, true]);
    expect(account.links.map((link) => [link.source, link.target, link.value.toString()])).toEqual([["synthetic:refunds", "account:card", "25.00"]]);
  });

  it("without a savings node, a deficit still leaves Income's outflow at income", async () => {
    selectReturns([{ amountBase: "100" }], [group("living", "150"), group("refund", "-30")]);

    const { links } = await buildIncomeToExpenseGroups(filters, 5, false);

    expect([from(links, "synthetic:income"), from(links, "synthetic:deficit"), into(links, "categoryGroup:living")]).toEqual([100, 20, 150]);
    expect(positive(links)).toBe(true);
  });
});

describe("report reads", () => {
  beforeEach(() => vi.clearAllMocks());

  it("the Sankey response keeps each node's label", async () => {
    const repository = new CompositeReportRepository();
    const preflight = vi.spyOn(repository as unknown as ReportInternals, "assertFxRatesAvailable").mockResolvedValue();
    const tx = {
      select: vi.fn()
        .mockReturnValueOnce(rows([{ role: "owner" }]))
        .mockReturnValueOnce(rows([{ currency: "ZMW" }]))
        .mockReturnValueOnce(rows([{ amountBase: "1000" }]))
        .mockReturnValueOnce(rows([group("rent", "100"), group("food", "90")])),
      execute: vi.fn().mockResolvedValue({ rows: [] }),
    };
    vi.mocked(db.transaction).mockImplementationOnce(async operation => operation(tx as never));

    const result = await repository.getSankey("household-1", {
      from: "2026-10-01", to: "2026-10-31", userId: "actor-1", mode: "income_to_expense_groups", maxNodes: 1, includeSavingsNode: false,
    });

    expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
    expect(preflight).toHaveBeenCalledWith("household-1", "ZMW", expect.objectContaining({ rateSources: expect.anything() }), tx);
    expect(tx.select).toHaveBeenCalledTimes(4);
    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
    expect(result.sankey.nodes.find((node) => node.id === "synthetic:other")?.label).toBe("Other");
    expect(result.sankey.nodes.find((node) => node.id === "synthetic:income")?.label).toBe("Income");
  });

  it("the breakdown's rows and total come from one statement, so a later write cannot invent an Other", async () => {
    const repository = new SpendingReportRepository();
    const preflight = vi.spyOn(repository as unknown as ReportInternals, "assertFxRatesAvailable").mockResolvedValue();
    const tx = {
      select: vi.fn().mockReturnValueOnce(rows([{ role: "owner" }])).mockReturnValueOnce(rows([{ currency: "ZMW" }])),
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [{ missing: false }] })
        .mockResolvedValueOnce({ rows: [{ entity_id: "rent", label: "Rent", value: "100", color: null, grand_total: "100" }] })
        .mockResolvedValueOnce({ rows: [{ total: "75" }] }),
    };
    vi.mocked(db.transaction).mockImplementationOnce(async operation => operation(tx as never));

    const result = await repository.getSpendingBreakdown("household-1", {
      from: "2026-10-01", to: "2026-10-31", userId: "actor-1", groupBy: "categoryGroup", limit: 1, includeOther: true,
    });

    expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
    expect(preflight).toHaveBeenCalledWith("household-1", "ZMW", expect.objectContaining({ rateSources: expect.anything() }), tx);
    expect(tx.execute).toHaveBeenCalledTimes(2);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
    expect(result.total.amount).toBe("100.00");
    expect(result.items.map((item) => [item.id, item.value.amount])).toEqual([["rent", "100.00"]]);
  });

  it("refuses household spending after a role change before selecting currency or inputs", async () => {
    const repository = new SpendingReportRepository();
    const tx = { select: vi.fn().mockReturnValue(rows([{ role: "member" }])), execute: vi.fn() };
    vi.mocked(db.transaction).mockImplementationOnce(async operation => operation(tx as never));

    await expect(repository.getSpendingBreakdown("household-1", {
      from: "2026-10-01", to: "2026-10-31", userId: "actor-1", groupBy: "tag", scope: "household",
    })).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect(tx.select).toHaveBeenCalledTimes(1);
    expect(tx.execute).not.toHaveBeenCalled();
  });
});
