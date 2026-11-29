/**
 * Codex #57 note: the default Cash Flow Sankey shows each node's name, never
 * its internal id ("synthetic:other"). Renders the real Nivo chart at a fixed
 * size, since jsdom gives the responsive wrapper no width.
 */
import { render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@nivo/sankey", async (importOriginal) => {
  const nivo = await importOriginal<typeof import("@nivo/sankey")>();
  return {
    ...nivo,
    ResponsiveSankey: (props: Omit<ComponentProps<typeof nivo.Sankey>, "width" | "height">) => (
      <nivo.Sankey {...props} width={600} height={400} animate={false} />
    ),
  };
});

import CashFlowSankey from "../components/CashFlowSankey";

describe("CashFlowSankey labels", () => {
  it("draws the Other node's friendly label, not its id", () => {
    const data = {
      nodes: [
        { id: "synthetic:income", label: "Income", nodeColor: "#4CAF50", entityType: "synthetic" as const, entityId: "income" },
        { id: "categoryGroup:rent", label: "Rent", nodeColor: "#9E9E9E", entityType: "categoryGroup" as const, entityId: "rent" },
        { id: "synthetic:other", label: "Other", nodeColor: "#9E9E9E", entityType: "synthetic" as const, entityId: "other" },
      ],
      links: [
        { source: "synthetic:income", target: "categoryGroup:rent", value: 100 },
        { source: "synthetic:income", target: "synthetic:other", value: 65 },
      ],
    };

    const { container } = render(<CashFlowSankey data={data as ComponentProps<typeof CashFlowSankey>["data"]} />);

    expect(screen.getByText("Other")).toBeInTheDocument();
    expect(screen.getByText("Income")).toBeInTheDocument();
    expect(container.textContent).not.toContain("synthetic:");
  });
});
