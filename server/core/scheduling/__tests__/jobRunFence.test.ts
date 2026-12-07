import { describe, expect, it, vi } from "vitest";
import type { TransactionType } from "../../../utils/withTransaction";
import { assertJobRunCurrent, runUnderFence } from "../jobRunFence";

// A transaction that fails the test if the fence reads the journal.
const untouchedTx = { select: vi.fn(() => { throw new Error("journal read"); }) } as unknown as TransactionType;

describe("assertJobRunCurrent", () => {
  it("does nothing outside a scheduled run, so HTTP and signed writes are not fenced", async () => {
    await expect(assertJobRunCurrent(untouchedTx)).resolves.toBeUndefined();
  });

  it("rejects a run whose lease was lost without reading the journal", async () => {
    const fence = { runId: "run-1", isLeaseLost: () => true };
    await expect(runUnderFence(fence, () => assertJobRunCurrent(untouchedTx))).rejects.toMatchObject({ code: "RUN_SUPERSEDED" });
  });
});
