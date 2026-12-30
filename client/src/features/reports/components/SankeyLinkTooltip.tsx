import { svgDefaultProps, type DefaultLink, type DefaultNode, type SankeyLinkDatum } from "@nivo/sankey";
import type { MoneyValue } from "@shared/money";
import { formatCurrency } from "../utils/reportFormatters";

/** A diagram link: `value` only sizes the drawing, `amount` is the money as the server sent it. */
export interface SankeyMoneyLink extends DefaultLink {
  amount?: MoneyValue;
}

const DefaultLinkTooltip = svgDefaultProps.linkTooltip;

/** The chart's own hover box, with the link's exact amount in its currency. */
export function SankeyLinkTooltip<N extends DefaultNode>({ link }: { link: SankeyLinkDatum<N, SankeyMoneyLink> }) {
  const formattedValue = link.amount === undefined ? link.formattedValue : formatCurrency(link.amount, null);
  return <DefaultLinkTooltip link={{ ...link, formattedValue }} />;
}
