import { describe, expect, it, vi } from "vitest";
import type { TransactionType } from "../../../utils/withTransaction";
import { assertJobRunCurrent, runUnderFence } from "../jobRunFence";

// A transaction that fails the test if the fence reads the journal.
const untouchedTx = { select: vi.fn(() => { throw new Error("journal read"); }) } as unknown as TransactionType;

// A transaction whose journal read returns the run's row, still `running`.
const runningRowTx = {
  select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "run-1" }] }) }) }),
} as unknown as TransactionType;

describe("assertJobRunCurrent", () => {
  it("accepts a run that holds its lease and whose journal row is still running", async () => {
    const fence = { runId: "run-1", isLeaseLost: () => false };
    await expect(runUnderFence(fence, () => assertJobRunCurrent(runningRowTx))).resolves.toBeUndefined();
  });

  it("rejects a run whose lease was lost while its journal row was being locked", async () => {
    // The first lease read (before the row) finds it held; the second (after the row is held) finds it lost.
    let leaseReads = 0;
    const fence = { runId: "run-1", isLeaseLost: () => ++leaseReads > 1 };
    await expect(runUnderFence(fence, () => assertJobRunCurrent(runningRowTx))).rejects.toMatchObject({ code: "RUN_SUPERSEDED" });
  });

  it("does nothing outside a scheduled run, so HTTP and signed writes are not fenced", async () => {
    await expect(assertJobRunCurrent(untouchedTx)).resolves.toBeUndefined();
  });

  it("rejects a run whose lease was lost without reading the journal", async () => {
    const fence = { runId: "run-1", isLeaseLost: () => true };
    await expect(runUnderFence(fence, () => assertJobRunCurrent(untouchedTx))).rejects.toMatchObject({ code: "RUN_SUPERSEDED" });
  });
});
