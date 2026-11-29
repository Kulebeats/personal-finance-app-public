/**
 * NEW-34 (RC-11): parts foot to the total rounded once, by largest remainder.
 */
import { describe, expect, it } from "vitest";
import { Money } from "../../../core/money";
import { footToTotal, toCents } from "../footing";

const zmw = (value: string) => new Money(value, "ZMW");
const foot = (values: string[]) => {
  const { total, parts } = footToTotal(values.map(zmw), "ZMW");
  return { total: total.toString(), parts: parts.map((part) => part.toString()) };
};

describe("footToTotal", () => {
  it("rounds the precise sum once and gives the leftover cent to the first of equal remainders", () => {
    expect(foot(["30.4125", "30.4125"])).toEqual({ total: "60.83", parts: ["30.42", "30.41"] });
  });

  it("gives leftover cents to the largest remainders first", () => {
    expect(foot(["1.004", "1.008", "1.006"])).toEqual({ total: "3.02", parts: ["1.00", "1.01", "1.01"] });
  });

  it("leaves parts that are already cents as they are", () => {
    expect(foot(["10.00", "0.50", "2.25"])).toEqual({ total: "12.75", parts: ["10.00", "0.50", "2.25"] });
  });

  it("foots negative parts (refunds) too", () => {
    expect(foot(["30.4125", "-0.0050"])).toEqual({ total: "30.41", parts: ["30.41", "0.00"] });
  });

  it("has a zero total and no parts for nothing", () => {
    expect(foot([])).toEqual({ total: "0.00", parts: [] });
  });

  it("always sums the parts to the total", () => {
    const values = ["0.333", "0.333", "0.334", "12.3456", "7.0049", "0.005"];
    const { total, parts } = footToTotal(values.map(zmw), "ZMW");
    expect(parts.reduce((sum, part) => sum.add(part), Money.zero("ZMW")).toString()).toBe(total.toString());
    expect(total.toString()).toBe(toCents(values.map(zmw).reduce((sum, part) => sum.add(part)), "ZMW").toString());
  });
});
