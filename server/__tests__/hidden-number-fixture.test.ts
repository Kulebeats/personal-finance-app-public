import { describe, expect, it } from "vitest";
import { textWithoutIds } from "./hidden-number-fixture";

describe("textWithoutIds", () => {
  it("ignores a hidden amount's digits inside an id or a timestamp", () => {
    const body = {
      id: "0c1f7350-4200-4a1b-9056-105642007350",
      createdAt: "2026-11-29T10:56:42.007Z",
      currentAmount: null,
    };
    for (const hidden of ["7350", "4200", "1056"]) expect(textWithoutIds(body)).not.toContain(hidden);
  });

  it("still finds the hidden amount wherever a real value carries it", () => {
    const leaks = [
      { currentAmount: { amount: "7350.00", currency: "ZMW" } },
      { data: [{ metadata: { balanceAfter: 7350.01 } }] },
      { progress: 105.6 },
      { message: "Synthetic goal reached 4200.00" },
      { id: "0c1f7350-4200-4a1b-9056-105642007350", target: "4200" },
    ];
    expect(leaks.map((body) => /7350|105\.6|4200/.test(textWithoutIds(body)))).toEqual([true, true, true, true, true]);
  });
});
