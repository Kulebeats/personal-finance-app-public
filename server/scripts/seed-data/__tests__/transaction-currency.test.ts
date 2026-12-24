import { describe, expect, it } from "vitest";
import { buildSeedTransactions, seedTransactionAccount } from "../transactions";

describe("seed transaction currency", () => {
  it("keeps each regular seed amount in its posting account's currency", () => {
    const main = seedTransactionAccount({ id: "existing-main", currency: "USD" });
    const card = seedTransactionAccount({ id: "new-card", currency: "ZMW" });
    const rows = buildSeedTransactions(main, card);

    expect(rows.find((row) => row.days === 1)).toMatchObject({
      name: "Monthly Salary",
      amount: "15000.00",
      accountId: "existing-main",
      currency: "USD",
    });
    expect(rows.find((row) => row.name === "Netflix")).toMatchObject({
      amount: "45.00",
      accountId: "new-card",
      currency: "ZMW",
    });
    expect(new Set(rows.map((row) => `${row.accountId}:${row.currency}`))).toEqual(
      new Set(["existing-main:USD", "new-card:ZMW"]),
    );
  });

  it("returns the native currency of each analytics posting account", () => {
    const selectedAccounts = [
      { id: "usd-checking", currency: "USD" },
      { id: "zar-savings", currency: "ZAR" },
    ];

    expect(selectedAccounts.map(seedTransactionAccount)).toEqual([
      { accountId: "usd-checking", currency: "USD" },
      { accountId: "zar-savings", currency: "ZAR" },
    ]);
  });

  it.each([null, "", "US1"])("refuses an account with unbookable currency %s", (currency) => {
    expect(() => seedTransactionAccount({ id: "unbookable-account", currency })).toThrow(
      "does not have a valid currency",
    );
  });
});
