import { describe, expect, it, vi } from "vitest";
import { sendInBatches } from "../bulkBatches";

const ids = (count: number) => Array.from({ length: count }, (_, index) => `t${index}`);

describe("sendInBatches", () => {
  it("sends at most 100 at a time, in order, and adds the counts up", async () => {
    const send = vi.fn(async (batch: string[]) => ({ successCount: batch.length - 1, totalCount: batch.length }));
    expect(await sendInBatches(ids(250), send)).toEqual({ successCount: 247, totalCount: 250 });
    expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 50]);
    expect(send.mock.calls.flatMap(([batch]) => batch)).toEqual(ids(250));
  });

  it("stops at the first failed batch", async () => {
    const send = vi.fn().mockResolvedValueOnce({ successCount: 100, totalCount: 100 }).mockRejectedValue(new Error("offline"));
    await expect(sendInBatches(ids(250), send)).rejects.toThrow("offline");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("rejects a reply without counts instead of adding it as zero", async () => {
    await expect(sendInBatches(ids(1), vi.fn().mockResolvedValue(undefined))).rejects.toThrow();
  });
});
