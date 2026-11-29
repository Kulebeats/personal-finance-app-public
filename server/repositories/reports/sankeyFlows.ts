/**
 * Sankey flows as positive magnitudes that still foot to the signed totals
 * (NEW-34, Codex B2).
 *
 * A refund is money coming back, so it is drawn as a flow out of a source,
 * never as a negative link. In the income view a net refund first offsets
 * spending, income funds the rest, and what each source has left is saved.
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

export interface FundedFlows {
  links: SankeyLink[];
  /** What income has left after spending; negative when spending exceeds it. */
  incomeLeft: Money;
  /** What the refunds have left after offsetting all spending. */
  refundsLeft: Money;
}

/**
 * Funds each outflow from refunds first (from the last outflow back), then
 * from income. Every link is positive and each outflow's inflows add up to it.
 */
export function fundOutflows(outflows: readonly Outflow[], income: FundingSource, refunds: FundingSource): FundedFlows {
  const fromRefunds = outflows.reduceRight<{ left: Money; shares: Money[] }>((acc, outflow) => {
    const share = acc.left.lt(outflow.amount) ? acc.left : outflow.amount;
    return { left: acc.left.subtract(share), shares: [share, ...acc.shares] };
  }, { left: refunds.amount, shares: [] });

  const links = outflows.flatMap((outflow, index) => {
    const share = fromRefunds.shares[index];
    const rest = outflow.amount.subtract(share);
    return [
      ...(share.isPositive() ? [{ source: refunds.id, target: outflow.target, value: share, meta: outflow.meta }] : []),
      ...(rest.isPositive() ? [{ source: income.id, target: outflow.target, value: rest, meta: outflow.meta }] : []),
    ];
  });
  const incomeSpent = links
    .filter((link) => link.source === income.id)
    .reduce((sum, link) => sum.add(link.value), Money.zero(income.amount.currency));
  return { links, incomeLeft: income.amount.subtract(incomeSpent), refundsLeft: fromRefunds.left };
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
