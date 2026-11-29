/**
 * Sankey flows as positive magnitudes that still foot to the signed totals
 * (NEW-34, Codex B2).
 *
 * A refund is money coming back, so it is drawn as a flow out of a source,
 * never as a negative link. In the income view a net refund first offsets
 * spending, income funds the rest up to what it is, a Deficit source funds
 * any spending beyond both, and what each source has left is saved.
 *
 * @module repositories/reports/sankeyFlows
 */
import { Money } from "../../core/money";
import { addToLink } from "./sankeyFooting";
import type { SankeyLink, SankeyNode } from "./SankeyNodes";

export const INCOME_NODE: SankeyNode = {
  id: "synthetic:income", label: "Income", nodeColor: "#4CAF50", entityType: "synthetic", entityId: "income",
};

export const SAVINGS_NODE: SankeyNode = {
  id: "synthetic:savings", label: "Savings", nodeColor: "#2196F3", entityType: "synthetic", entityId: "savings",
};

export const REFUNDS_NODE: SankeyNode = {
  id: "synthetic:refunds",
  label: "Refunds",
  nodeColor: "#8BC34A",
  entityType: "synthetic",
  entityId: "refunds",
};

/** A positive amount to be funded, and where it goes. */
export interface Outflow {
  target: string;
  meta: SankeyLink["meta"];
  amount: Money;
}

export interface FundingSource {
  id: string;
  amount: Money;
}

export const DEFICIT_NODE: SankeyNode = {
  id: "synthetic:deficit", label: "Deficit", nodeColor: "#E57373", entityType: "synthetic", entityId: "deficit",
};

export interface FundedFlows {
  links: SankeyLink[];
  /** What income has left after spending (never negative). */
  incomeLeft: Money;
  /** What the refunds have left after offsetting all spending. */
  refundsLeft: Money;
}

/** Takes up to `available` from each amount, in order. */
function take(amounts: readonly Money[], available: Money): { shares: Money[]; left: Money } {
  return amounts.reduce<{ shares: Money[]; left: Money }>((acc, amount) => {
    const share = acc.left.lt(amount) ? acc.left : amount;
    return { shares: [...acc.shares, share], left: acc.left.subtract(share) };
  }, { shares: [], left: available });
}

/**
 * Funds each outflow from refunds first (from the last outflow back), then
 * from income up to what income is, then from the Deficit source for the rest
 * (spending beyond income and refunds, Codex 09:10Z). Every link is positive
 * and each outflow's inflows add up to it, so Income never sends out more
 * than it has.
 */
export function fundOutflows(outflows: readonly Outflow[], income: FundingSource, refunds: FundingSource): FundedFlows {
  const zero = Money.zero(income.amount.currency);
  const amounts = outflows.map((outflow) => outflow.amount);
  const fromRefunds = take([...amounts].reverse(), refunds.amount);
  const refundShares = [...fromRefunds.shares].reverse();
  const afterRefunds = amounts.map((amount, index) => amount.subtract(refundShares[index]));
  const fromIncome = take(afterRefunds, income.amount.isPositive() ? income.amount : zero);

  const links = outflows.flatMap((outflow, index) => {
    const deficit = afterRefunds[index].subtract(fromIncome.shares[index]);
    return ([[refunds.id, refundShares[index]], [income.id, fromIncome.shares[index]], [DEFICIT_NODE.id, deficit]] as const)
      .filter(([, value]) => value.isPositive())
      .map(([source, value]) => ({ source, target: outflow.target, value, meta: outflow.meta }));
  });
  return { links, incomeLeft: fromIncome.left, refundsLeft: fromRefunds.left };
}

/**
 * Redraws each negative link (a refund on that pair) as a positive link from
 * the Refunds source into the link's source, merged per source. Refunds has
 * no inflow, so the graph stays acyclic.
 */
export function refundsAsSource(links: readonly SankeyLink[]): SankeyLink[] {
  const refunds = new Map<string, SankeyLink>();
  for (const link of links.filter((candidate) => candidate.value.isNegative())) {
    addToLink(refunds, {
      source: REFUNDS_NODE.id, target: link.source, value: link.value.negated(),
      meta: { entityType: "synthetic", entityId: "refunds" },
    });
  }
  return [...links.filter((link) => link.value.isPositive()), ...refunds.values()];
}
