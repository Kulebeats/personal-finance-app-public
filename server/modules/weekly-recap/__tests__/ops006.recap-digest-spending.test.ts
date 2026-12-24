import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendEmail } from "../../../services/emailService";
import { formatDigestSpending, type DigestSpendGroup } from "../recap-spending.reader";
import { sendWeeklyRecapEmail } from "../weekly-recap.email.service";

const storage = vi.hoisted(() => ({
  select: vi.fn(),
  execute: vi.fn(),
  transaction: vi.fn(),
  findMember: vi.fn(),
  readSettings: vi.fn(),
  writeAudit: vi.fn(),
}));
vi.mock("../../../db", () => ({
  db: { select: storage.select, execute: storage.execute, transaction: storage.transaction },
  pool: {},
}));
vi.mock("../../../services/emailService", () => ({ sendEmail: vi.fn() }));
vi.mock("../../../repositories/HouseholdRepository", () => ({
  householdRepository: { findMember: storage.findMember },
}));
vi.mock("../../../repositories/UserDisplayPreferences", () => ({
  getWeeklyRecapSettings: storage.readSettings,
}));
vi.mock("../../../services/AnalyticsService", () => ({ analyticsService: {} }));
vi.mock("../../../services/RecurringService", () => ({ recurringService: {} }));
vi.mock("../../../utils/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const zarGroups: DigestSpendGroup[] = [
  {
    current: true, id: "groceries", label: "Groceries",
    amount: "100000000000000.04", total: "140000000000000.01", missing: false,
  },
  {
    current: true, id: "other", label: "Other",
    amount: "39999999999999.97", total: "140000000000000.01", missing: false,
  },
  {
    current: false, id: "groceries", label: "Groceries",
    amount: "100000000000000.00", total: "100000000000000.00", missing: false,
  },
];

describe("digest spending amounts", () => {
  it("keeps the exact ZAR amounts alongside lossy numeric totals and categories", () => {
    const spending = formatDigestSpending(zarGroups, "ZAR");

    expect(spending).toMatchObject({ total: 140_000_000_000_000.02, hasData: true, changePercent: 40 });
    expect(spending.topCategories[0]).toMatchObject({
      name: "Groceries", amount: 100_000_000_000_000.05, percent: 71.43,
    });
    expect.soft(spending).toHaveProperty("totalMoney", { amount: "140000000000000.01", currency: "ZAR" });
    expect.soft(spending.topCategories[0]).toHaveProperty("amountMoney", { amount: "100000000000000.04", currency: "ZAR" });
  });

  it("retains a genuine zero total and category with their currency", () => {
    const spending = formatDigestSpending([
      { current: true, id: "netted", label: "Netted spending", amount: "0", total: "0", missing: false },
    ], "ZAR");

    expect(spending).toMatchObject({ total: 0, hasData: true, changePercent: null });
    expect(spending.topCategories[0]).toMatchObject({ amount: 0, percent: 0 });
    expect.soft(spending).toHaveProperty("totalMoney", { amount: "0.00", currency: "ZAR" });
    expect.soft(spending.topCategories[0]).toHaveProperty("amountMoney", { amount: "0.00", currency: "ZAR" });
  });

  it("preserves three-minor-unit KWD rounding in the exact DTOs", () => {
    const spending = formatDigestSpending([
      { current: true, id: "groceries", label: "Groceries", amount: "8.8888", total: "12.3456", missing: false },
      { current: true, id: "other", label: "Other", amount: "3.4568", total: "12.3456", missing: false },
    ], "KWD");

    expect(spending.total).toBe(12.346);
    expect(spending.topCategories[0].amount).toBe(8.889);
    expect.soft(spending).toHaveProperty("totalMoney", { amount: "12.346", currency: "KWD" });
    expect.soft(spending.topCategories[0]).toHaveProperty("amountMoney", { amount: "8.889", currency: "KWD" });
  });
});

const recipient = {
  userId: "digest-recipient",
  householdId: "digest-household",
  email: "digest-recipient@example.invalid",
};
const weekStart = "2026-10-25";
const weekEnd = "2026-10-31";
const inMemorySend = vi.mocked(sendEmail);

function seedRelease(spending: DigestSpendGroup[], currency = "ZAR") {
  const grant = [{
    role: "owner", currency, consent: true,
    email: recipient.email, verified: true, emailEnabled: true,
  }];
  const readGrant = vi.fn().mockResolvedValue(grant);
  storage.select.mockReturnValue({
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    where: readGrant,
  });
  storage.findMember.mockResolvedValue({ role: "owner" });
  storage.readSettings.mockResolvedValue({ enabled: true, emailEnabled: true, includeRecurring: false });
  // Execute stops at the DB boundary; the real release reader builds and formats the digest.
  storage.execute.mockResolvedValue({
    rows: [{ outcome: "ready", worth: [], visible: [], spending, bills: [] }],
  });
  storage.transaction.mockImplementation(async (run: (tx: object) => Promise<unknown>) => {
    return run({ insert: () => ({ values: storage.writeAudit }) });
  });
  storage.writeAudit.mockResolvedValue(undefined);
  inMemorySend.mockResolvedValue(true);
  return readGrant;
}

function sendForRecipient() {
  return sendWeeklyRecapEmail(recipient.userId, recipient.householdId, recipient.email, weekStart, weekEnd);
}

describe("eligible recipient's spending digest", () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it.each(["ZAR", "zar"])("renders the exact spending total and category for saved %s", async (savedCurrency) => {
    const readGrant = seedRelease(zarGroups, savedCurrency);

    expect(await sendForRecipient()).toBe("sent");
    expect(readGrant).toHaveBeenCalledTimes(1);
    expect(storage.findMember).toHaveBeenCalledExactlyOnceWith(recipient.householdId, recipient.userId);
    expect(storage.readSettings).toHaveBeenCalledExactlyOnceWith(recipient.userId);
    expect(storage.execute).toHaveBeenCalledTimes(1);
    const { params } = new PgDialect().sqlToQuery(storage.execute.mock.calls[0][0]);
    expect(params).toContain(savedCurrency);
    expect(inMemorySend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      to: recipient.email,
      subject: expect.stringContaining(`${weekStart} to ${weekEnd}`),
      throwOnUnknownDelivery: true,
    }));
    expect(storage.writeAudit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: recipient.userId, householdId: recipient.householdId, action: "PROCESS", entityType: "data_export",
      details: expect.objectContaining({ exportType: "weekly_recap_email", weekStart, weekEnd }),
    }));

    const html = inMemorySend.mock.calls[0][0].html;
    expect(html).toContain("+40.0% vs last week");
    const total = html.match(/<div class="metric-title">Spending<\/div>\s*<div class="metric-value">([^<]+)<\/div>/)?.[1];
    const groceries = html.match(/<span class="category-name">Groceries<\/span>\s*<span class="category-amount">([^<]+)<\/span>/)?.[1];
    expect(total).toBeDefined();
    expect(groceries).toBeDefined();

    expect.soft(total?.replace(/\s+/g, " "), "digest spending total").toBe("ZAR 140,000,000,000,000.01");
    expect.soft(groceries?.replace(/\s+/g, " "), "digest grocery category").toBe("ZAR 100,000,000,000,000.04");
  });

  it("prints the total without presenting withheld category details as zero spending", async () => {
    const totals = [{ ...zarGroups[0], summary_only: true }, zarGroups[2]];
    seedRelease(totals);
    expect(await sendForRecipient()).toBe("sent");
    const html = inMemorySend.mock.calls[0][0].html;
    expect(html).toContain("140,000,000,000,000.01");
    expect(html).not.toContain('<ul class="category-list">');
    expect(html).not.toContain("No spending this week");
  });

  it("still says there was no spending when the eligible current period is empty", async () => {
    seedRelease([zarGroups[2]]);
    expect(await sendForRecipient()).toBe("sent");
    const html = inMemorySend.mock.calls[0][0].html;
    expect(html).toMatch(/Spending<\/div>\s*<div class="metric-value">ZAR\s+0\.00<\/div>/);
    expect(html).toContain("No spending this week");
  });

  it("does not send or audit when a visible booked currency is unproven", async () => {
    seedRelease(zarGroups.map(row => ({ ...row, unknown_unit: true })));
    expect(await sendForRecipient()).toBe("unbuildable");
    expect(inMemorySend).not.toHaveBeenCalled();
    expect(storage.writeAudit).not.toHaveBeenCalled();
  });

  it("does not send or audit a digest when the spending query signals missing FX", async () => {
    seedRelease(zarGroups.map(row => ({ ...row, missing: true })));

    expect(await sendForRecipient()).toBe("unbuildable");
    expect(storage.execute).toHaveBeenCalledTimes(1);
    expect(inMemorySend).not.toHaveBeenCalled();
    expect(storage.transaction).not.toHaveBeenCalled();
    expect(storage.writeAudit).not.toHaveBeenCalled();
  });
});
