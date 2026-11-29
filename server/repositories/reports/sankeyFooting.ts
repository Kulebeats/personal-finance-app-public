/**
 * Sankey totals that reconcile with the other reports (NEW-34, RC-11).
 *
 * Every eligible expense allocation counts, signed: a refund reduces the
 * total as it does in cash flow and the spending breakdown, and entries past
 * the `maxNodes` cap are folded into one "Other" node instead of dropped.
 * Links are footed with `footToTotal`, so they add up to the precise total
 * rounded once.
 *
 * @module repositories/reports/sankeyFooting
 */
import { Money } from "../../core/money";
import { footToTotal } from "./footing";
import type { SankeyLink, SankeyNode } from "./SankeyNodes";

export const OTHER_NODE: SankeyNode = {
  id: "synthetic:other",
  label: "Other",
  nodeColor: "#9E9E9E",
  entityType: "synthetic",
  entityId: "other",
};

export interface RankedTotals<T> {
  /** The largest positive entries, at most `maxNodes`. */
  top: Array<[string, T]>;
  /** Every other entry: smaller positives, zeros and net refunds. */
  rest: Array<[string, T]>;
}

/** Signed totals by key, largest first; ties by key, so the order is stable. */
export function rankTotals<T extends { total: Money }>(totals: Map<string, T>, maxNodes: number): RankedTotals<T> {
  const ordered = Array.from(totals.entries())
    .sort((a, b) => b[1].total.amount.comparedTo(a[1].total.amount) || a[0].localeCompare(b[0]));
  const top = ordered.filter(([, entry]) => entry.total.isPositive()).slice(0, maxNodes);
  const kept = new Set(top.map(([key]) => key));
  return { top, rest: ordered.filter(([key]) => !kept.has(key)) };
}

/** The signed sum of entries' totals. */
export function sumTotals<T extends { total: Money }>(entries: Array<[string, T]>, currency: string): Money {
  return entries.reduce((sum, [, entry]) => sum.add(entry.total), Money.zero(currency));
}

/**
 * Foots signed links (in a stable source/target order) to their precise sum
 * rounded once; links that round to zero are dropped, which leaves the sum.
 */
export function footLinks(links: readonly SankeyLink[], currency: string): { links: SankeyLink[]; total: Money } {
  const ordered = [...links].sort((a, b) => `${a.source}|${a.target}`.localeCompare(`${b.source}|${b.target}`));
  const footed = footToTotal(ordered.map((link) => link.value), currency);
  return {
    total: footed.total,
    links: ordered.map((link, index) => ({ ...link, value: footed.parts[index] })).filter((link) => !link.value.isZero()),
  };
}

/** The nodes the links touch, once each, in first-seen order. */
export function nodesFor(links: readonly SankeyLink[], resolve: (id: string) => SankeyNode): SankeyNode[] {
  const ids = new Set(links.flatMap((link) => [link.source, link.target]));
  return Array.from(ids, resolve);
}

/**
 * Adds the link's value to the caller's local accumulator under its source
 * and target (one map per report build; links themselves stay immutable).
 */
export function addToLink(links: Map<string, SankeyLink>, link: SankeyLink): void {
  const key = `${link.source}|${link.target}`;
  const current = links.get(key);
  links.set(key, current ? { ...current, value: current.value.add(link.value) } : link);
}

/** Splits a node id ("account:<uuid>") into its kind and entity id. */
export function parseNodeId(id: string): { kind: string; entityId: string } {
  const colon = id.indexOf(":");
  return { kind: id.slice(0, colon), entityId: id.slice(colon + 1) };
}
