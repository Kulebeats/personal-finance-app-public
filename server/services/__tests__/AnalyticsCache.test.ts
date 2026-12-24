import { beforeEach, describe, expect, it, vi } from "vitest";

const redisMock = vi.hoisted(() => ({
  get: vi.fn(),
  setex: vi.fn(),
  scanStream: vi.fn(),
  pipeline: vi.fn(),
}));

vi.mock("../../config/redis", () => ({
  redis: redisMock,
  productionRedis: null,
}));

describe("AnalyticsCache", () => {
  beforeEach(() => {
    redisMock.get.mockReset();
    redisMock.setex.mockReset();
    redisMock.get.mockResolvedValue(null);
    redisMock.setex.mockResolvedValue("OK");
  });

  it.each([
    "spendingBreakdown", "cashflow", "transactions", "sankey",
    "customChart", "spendingTrend", "subcategoryBreakdown", "expenseClassification",
    "income", "savingsRate", "forecast",
  ] as const)("computes identical %s requests without using an old ordinary cache entry", async endpoint => {
    const { AnalyticsCache } = await import("../AnalyticsCache");
    const cache = new AnalyticsCache();
    const priorEntry = { data: { total: "987.65" }, generatedAt: "2026-01-30T12:00:00.000Z" };
    redisMock.get.mockImplementation(async (key: string) =>
      key.startsWith(`analytics:${endpoint}:household-1:user-1:v1:`) ? JSON.stringify(priorEntry) : null,
    );
    const params = {
      from: "2026-01-01", to: "2026-01-31", scope: "household", userId: "user-1",
      ...(endpoint === "cashflow" ? { includeForecast: false } : {}),
    };
    const compute = vi.fn().mockResolvedValueOnce({ total: "70.50" }).mockResolvedValueOnce({ total: "20.00" });
    const firstTime = "2026-01-31T12:00:00.000Z";
    const secondTime = "2026-01-31T12:00:01.000Z";

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(firstTime));
      const first = await cache.getOrCompute(endpoint, "household-1", params, compute);
      vi.setSystemTime(new Date(secondTime));
      const second = await cache.getOrCompute(endpoint, "household-1", params, compute);

      expect(first).toEqual({ total: "70.50", generatedAt: firstTime });
      expect(second).toEqual({ total: "20.00", generatedAt: secondTime });
      expect(compute).toHaveBeenCalledTimes(2);
      expect(redisMock.get).not.toHaveBeenCalled();
      expect(redisMock.setex).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "transactions", "sankey", "customChart", "spendingTrend", "subcategoryBreakdown", "expenseClassification",
    "income", "savingsRate", "forecast",
  ] as const)("%s refuses an invalidated required backend generation before returning the live result", async endpoint => {
    const { AnalyticsCache } = await import("../AnalyticsCache");
    const failure = new Error("Analytics binding was replaced");
    const getJson = vi.fn(async () => null);
    const setJson = vi.fn(async () => {});
    const assertCurrent = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw failure; });
    const cache = new AnalyticsCache({ assertCurrent, getJson, setJson, invalidate: async () => 0 });

    await expect(cache.getOrCompute(endpoint, "household-1", { userId: "user-1" }, async () => ({
      value: "7.50",
    }))).rejects.toBe(failure);
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(getJson).not.toHaveBeenCalled();
    expect(setJson).not.toHaveBeenCalled();
  });

  it("isolates cached report data by user, scope, and filters", async () => {
    const { AnalyticsCache } = await import("../AnalyticsCache");
    const cache = new AnalyticsCache();
    const compute = vi
      .fn()
      .mockResolvedValueOnce({ label: "user-1-household" })
      .mockResolvedValueOnce({ label: "user-1-mine" })
      .mockResolvedValueOnce({ label: "user-2-mine" })
      .mockResolvedValueOnce({ label: "user-1-mine-category" });

    await cache.getOrCompute(
      "dashboard",
      "household-1",
      {
        from: "2026-01-01",
        to: "2026-01-31",
        scope: "household",
        userId: "user-1",
      },
      compute,
    );

    await cache.getOrCompute(
      "dashboard",
      "household-1",
      {
        from: "2026-01-01",
        to: "2026-01-31",
        scope: "mine",
        userId: "user-1",
      },
      compute,
    );

    await cache.getOrCompute(
      "dashboard",
      "household-1",
      {
        from: "2026-01-01",
        to: "2026-01-31",
        scope: "mine",
        userId: "user-2",
      },
      compute,
    );

    await cache.getOrCompute(
      "dashboard",
      "household-1",
      {
        categoryId: "category-1",
        from: "2026-01-01",
        to: "2026-01-31",
        scope: "mine",
        userId: "user-1",
      },
      compute,
    );

    const keys = redisMock.setex.mock.calls.map(([key]) => String(key));

    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(4);
    expect(keys[0]).toContain("analytics:dashboard:household-1:user-1:v");
    expect(keys[1]).toContain("analytics:dashboard:household-1:user-1:v");
    expect(keys[2]).toContain("analytics:dashboard:household-1:user-2:v");
    expect(keys[3]).toContain("analytics:dashboard:household-1:user-1:v");
  });
});
