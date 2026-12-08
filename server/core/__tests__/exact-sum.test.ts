import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { Money } from "../money";
import { exactAdd, exactDivide, exactProduct, exactSubtract, exactSum } from "../money/exact-sum";

// USD 1000000.01 × 24.500099999999 = ZMW 24500100.24499999999999 (NEW-13F witness).
const EXACT = "24500100.24499999999999";

describe("exact money arithmetic (NEW-13F)", () => {
  it("keeps a 22-digit product exact where Money's 20-digit step moves the cent", () => {
    const product = exactProduct(new Money("1000000.01", "USD"), "24.500099999999", "ZMW");
    expect(product.toFullString()).toBe(EXACT);
    expect(product.toString()).toBe("24500100.24");
    expect(Money.zero("ZMW").add(product).toString()).toBe("24500100.25");
    expect(exactAdd(Money.zero("ZMW"), product).toString()).toBe("24500100.24");
  });

  it("sums, subtracts and averages without an intermediate rounding", () => {
    const part = new Money("2.124999999999", "ZMW");
    const total = exactSum([part, part], "ZMW");
    expect(total.toFullString()).toBe("4.249999999998");
    expect(total.toString()).toBe("4.25");
    expect(exactDivide(total, 2).toString()).toBe("2.12");
    expect(exactSubtract(Money.zero("ZMW"), new Money(EXACT, "ZMW")).toString()).toBe("-24500100.24");
  });

  it("refuses to mix currencies and leaves the global Decimal precision alone", () => {
    expect(() => exactAdd(new Money("1", "ZMW"), new Money("1", "USD"))).toThrow(/across currencies/);
    expect(Decimal.precision).toBe(20);
  });
});
