import { describe, expect, it } from "vitest";
import { letterTag, textWithoutIds } from "./hidden-number-fixture";

const HIDDEN = /7350|105\.6|4200/;
const ID = "0c1f7350-4200-4a1b-9056-105642007350";

describe("letterTag", () => {
  it("keeps different ids different and carries no digits", () => {
    expect(letterTag("e1d42004-7350-4a1b-9056-105642007350")).toBe("ehdkiggk");
    expect(letterTag("e1d42005-7350-4a1b-9056-105642007350")).toBe("ehdkiggl");
  });
});

describe("textWithoutIds", () => {
  it("ignores a hidden amount's digits inside a whole id value", () => {
    const body = { id: ID, data: [{ goalId: ID, metadata: { toGoalId: ID } }], goalIds: [ID], currentAmount: null };
    for (const hidden of ["7350", "4200", "1056"]) expect(textWithoutIds(body)).not.toContain(hidden);
  });

  it("ignores a hidden amount's digits inside a whole timestamp value", () => {
    const body = { createdAt: "2026-11-29T10:56:42.7350Z", data: { updatedAt: "2026-11-29T10:56:42.735Z" } };
    expect(textWithoutIds(body)).not.toContain("7350");
  });

  it("still finds the hidden amount wherever a real value carries it", () => {
    const leaks = [
      { currentAmount: { amount: "7350.00", currency: "ZMW" } },
      { data: [{ metadata: { balanceAfter: 7350.01 } }] },
      { progress: 105.6 },
      { message: "Synthetic goal reached 4200.00" },
      { id: ID, target: "4200" },
      // Codex B5: an id or a timestamp is masked only as a whole value at an id
      // or time field, so an amount glued to one is still a leak.
      { message: "2026-11-29T10:56:42.0077350.00" },
      { message: `0c1f7350-4200-4a1b-9056-10564200${"7350.00"}` },
      { createdAt: "2026-11-29T10:56:42.0077350.00" },
      { id: `0c1f7350-4200-4a1b-9056-10564200${"7350.00"}` },
      { message: `Moved to ${ID}` },
    ];
    expect(leaks.map((body) => HIDDEN.test(textWithoutIds(body)))).toEqual(leaks.map(() => true));
  });
});
