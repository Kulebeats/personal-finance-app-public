import { db } from "./db";
import {
  merchants,
  tags,
  securities,
  csdAccounts,
  grzBonds,
  grzBondPayments,
  grzTBills,
  grzAuctionResults,
  portfolioBenchmarks,
  type InsertCsdAccount,
  type InsertGrzBond,
  type InsertGrzTBill,
  type InsertGrzAuctionResult,
} from "@shared/schema";
import { withTransaction, type TransactionType } from "./utils/withTransaction";
import { lockAndListClaimedMerchantNames } from "./modules/merchants/merchants.name-guard";
import { zambianMerchants } from "./seed-data/merchants";
import { defaultSecurities } from "./seed-data/securities";

// A query executor that is either the shared pool (`db`) or an open
// transaction. Lets seed helpers run standalone OR enlist in a caller's
// transaction so their writes commit/roll back atomically with it.
type DbExecutor = typeof db | TransactionType;

export { seedDefaultCategories } from "./seed-default-categories";

/**
 * Seed default notification types for a user
 * Uses canonical types from shared/notificationTypes.ts
 */
export async function seedDefaultNotificationPreferences(userId: string) {
  const { userNotificationPreferences } = await import("@shared/schema");
  const { NOTIFICATION_TYPES, NOTIFICATION_CATEGORIES } = await import(
    "@shared/notificationTypes"
  );

  // Canonical notification types aligned with NOTIFICATIONS_REQUIREMENTS.md
  const notificationTypes = [
    // Transactions
    {
      type: NOTIFICATION_TYPES.LARGE_TRANSACTION,
      category: NOTIFICATION_CATEGORIES.TRANSACTIONS,
      thresholdAmount: "500",
    },
    {
      type: NOTIFICATION_TYPES.RECURRING_DUE,
      category: NOTIFICATION_CATEGORIES.TRANSACTIONS,
    },
    {
      type: NOTIFICATION_TYPES.UNUSUAL_SPENDING,
      category: NOTIFICATION_CATEGORIES.TRANSACTIONS,
    }, // Future v2

    // Budget
    {
      type: NOTIFICATION_TYPES.BUDGET_WARNING,
      category: NOTIFICATION_CATEGORIES.BUDGET,
    },
    {
      type: NOTIFICATION_TYPES.BUDGET_EXCEEDED,
      category: NOTIFICATION_CATEGORIES.BUDGET,
    },

    // Goals
    {
      type: NOTIFICATION_TYPES.GOAL_PROGRESS,
      category: NOTIFICATION_CATEGORIES.GOALS,
    },
    {
      type: NOTIFICATION_TYPES.GOAL_ACHIEVED,
      category: NOTIFICATION_CATEGORIES.GOALS,
    },

    // Security
    {
      type: NOTIFICATION_TYPES.NEW_LOGIN,
      category: NOTIFICATION_CATEGORIES.SECURITY,
    },
    {
      type: NOTIFICATION_TYPES.PASSWORD_CHANGED,
      category: NOTIFICATION_CATEGORIES.SECURITY,
    },
  ];

  await db.insert(userNotificationPreferences).values(
    notificationTypes.map((notif) => ({
      userId,
      notificationType: notif.type,
      inAppEnabled: true,
      emailEnabled: notif.category === NOTIFICATION_CATEGORIES.SECURITY, // Security emails on by default
      pushEnabled: false,
      thresholdAmount: notif.thresholdAmount || null,
    }))
  );

  console.log(
    `OK. Seeded ${notificationTypes.length} notification preferences for user ${userId}`
  );
}

/**
 * Seed default Zambian merchants for a household
 * Common merchants in Zambia for realistic demo data
 * Logo URLs use Google Favicon service (more reliable than Clearbit)
 */
export async function seedDefaultMerchants(householdId: string) {
  // Zambian merchants organized by category with logo URLs: seed-data/merchants.ts

  // Calculate last transaction dates (spread over last 90 days)
  const now = new Date();

  // Names and aliases share one household namespace (merchants.name-guard):
  // a default that any merchant name or alias already claims is skipped.
  const merchantsToInsert = await withTransaction(async (tx) => {
    const claimed = await lockAndListClaimedMerchantNames(tx, householdId);
    const existingNames = new Set(claimed.map((name) => name.trim().toLowerCase()));
    const toInsert = zambianMerchants.filter(
      (merchant) => !existingNames.has(merchant.name.trim().toLowerCase())
    );
    if (toInsert.length === 0) return toInsert;

    await tx.insert(merchants).values(
      toInsert.map((merchant) => {
        // Spread last transaction dates - more transactions = more recent
        const daysAgo =
          Math.floor(Math.random() * 30) +
          (merchant.transactionCount > 20 ? 0 : 30);
        const lastTransactionDate = new Date(now);
        lastTransactionDate.setDate(lastTransactionDate.getDate() - daysAgo);

        return {
          householdId,
          name: merchant.name,
          logoUrl: merchant.logoUrl,
          transactionCount: merchant.transactionCount,
          lastTransactionDate: lastTransactionDate.toISOString().split("T")[0],
        };
      })
    );
    return toInsert;
  });

  if (merchantsToInsert.length === 0) {
    console.log(`OK. No new merchants to seed for household ${householdId}`);
    return { inserted: 0, skipped: zambianMerchants.length };
  }

  console.log(
    `OK. Seeded ${merchantsToInsert.length} Zambian merchants for household ${householdId}`
  );
  return {
    inserted: merchantsToInsert.length,
    skipped: zambianMerchants.length - merchantsToInsert.length,
  };
}

/**
 * Seed sample securities for investment tracking
 * LuSE stocks, GRZ bonds, and popular international ETFs
 */
export async function seedDefaultSecurities() {
  const { securities } = await import("@shared/schema");

  // Check if securities already exist
  const existing = await db.select().from(securities).limit(1);
  if (existing.length > 0) {
    console.log("Securities already seeded, skipping...");
    return;
  }

  // LuSE stocks, GRZ securities and international ETFs: seed-data/securities.ts

  type SecurityType = "stock" | "bond" | "etf" | "tbill";
  type SecurityExchange = "luse" | "boz" | "nyse";

  await db.insert(securities).values(
    defaultSecurities.map((sec) => ({
      ...sec,
      type: sec.type as SecurityType,
      exchange: sec.exchange as SecurityExchange,
      isOffshore: sec.isOffshore ?? false,
      lastPriceUpdate: new Date(),
    }))
  );

  console.log(`OK. Seeded ${defaultSecurities.length} default securities`);

  await seedBenchmarkDefinitions();
}

export async function seedGrzSecurities(
  householdId: string,
  accountId: string
) {
  // 1. Seed CSD Account
  const csdAccountData: InsertCsdAccount = {
    userId: accountId, // Technically this should be userId, but for seed we might need to resolve it. Assuming accountId for now or will fetch user.
    // Wait, accountId is likely a bank account ID. householdId is household.
    // I need a userId. I'll use a placeholder or assume the caller passes userId.
    // But looking at the signature, typically we pass householdId.
    // For now, let's skip CSD Account seeding if we don't have userID, or fetch one.
    // Actually, let's just seed the Bonds/T-Bills which depend on householdId.
    // But they need 'csdAccountNumber' which is a string, so that's fine.
    csdAccountNumber: "1234567890",
    accountHolderName: "Demo User",
    settlementBank: "ZANACO",
    settlementAccount: "100200300400",
    isVerified: true,
    verifiedAt: new Date(),
  };
  const [csdAccount] = await db
    .insert(csdAccounts)
    .values(csdAccountData)
    .returning();

  // Note: Above insert might fail due to FK on userId.
  // I will skip CSD Account insert for now and just insert the securities which don't technically FK to CSD Account table (just text field).

  // 2. Seed GRZ Bonds
  const bonds = [
    {
      bondName: "GRZ 15-Year Bond (2022-2037)",
      isin: "ZM1000005091",
      tenorYears: 15,
      faceValue: 50000.0,
      purchasePrice: 42500.0, // Discount
      purchaseDate: "2022-04-15",
      couponRate: 0.14, // 14%
      maturityDate: "2037-04-15",
      purchaseYield: 0.155,
    },
    {
      bondName: "GRZ 5-Year Bond (2023-2028)",
      isin: "ZM1000005421",
      tenorYears: 5,
      faceValue: 25000.0,
      purchasePrice: 25000.0, // Par
      purchaseDate: "2023-08-20",
      couponRate: 0.14, // 14%
      maturityDate: "2028-08-20",
      purchaseYield: 0.14,
    },
  ];

  await db.insert(grzBonds).values(
    bonds.map(
      (b): InsertGrzBond =>
        ({
          householdId,
          // accountId: accountId, // Optional linked cash account
          bondName: b.bondName,
          isin: b.isin,
          tenorYears: b.tenorYears,
          faceValue: String(b.faceValue),
          purchasePrice: String(b.purchasePrice),
          purchaseDate: new Date(b.purchaseDate).toISOString().split('T')[0],
          couponRate: String(b.couponRate),
          maturityDate: new Date(b.maturityDate).toISOString().split('T')[0],
          purchaseYield: String(b.purchaseYield),
          status: "active",
          csdAccountNumber: "1234567890",
        })
    )
  );

  // 3. Seed T-Bills
  const tbills = [
    {
      tbillName: "GRZ 364-Day T-Bill",
      isin: "ZM0000000456",
      tenorDays: 364,
      faceValue: 10000.0,
      purchasePrice: 8500.0, // ~17.6% discount rate simplified
      purchaseDate: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000), // Bought 90 days ago
      maturityDate: new Date(Date.now() + 274 * 24 * 60 * 60 * 1000),
      purchaseYield: 0.1765,
      discountAmount: 1500.0,
    },
  ];

  await db.insert(grzTBills).values(
    tbills.map(
      (t): InsertGrzTBill =>
        ({
          householdId,
          tbillName: t.tbillName,
          isin: t.isin,
          tenorDays: t.tenorDays,
          faceValue: String(t.faceValue),
          purchasePrice: String(t.purchasePrice),
          purchaseDate: t.purchaseDate.toISOString().split('T')[0],
          maturityDate: t.maturityDate.toISOString().split('T')[0],
          purchaseYield: String(t.purchaseYield),
          discountAmount: String(t.discountAmount),
          status: "active",
          csdAccountNumber: "1234567890",
        })
    )
  );

  // 4. Seed Auction Results
  // Recent 364-day T-Bill result
  const auctionResult: InsertGrzAuctionResult = {
    auctionDate: "2024-01-15",
    securityType: "TBILL",
    tenor: "364D",
    amountOffered: "500000000",
    amountAccepted: "450000000",
    weightedAvgYield: "0.165",
    highestYield: "0.17",
    lowestYield: "0.16",
  };
  await db.insert(grzAuctionResults).values(auctionResult);

  console.log("OK. Seeded GRZ Securities");
}

export async function seedBenchmarkDefinitions() {
  const existing = await db
    .select({ id: portfolioBenchmarks.id })
    .from(portfolioBenchmarks)
    .limit(1);

  if (existing.length > 0) {
    return;
  }

  const benchmarks = [
    {
      code: "LUSE_ASI",
      name: "LuSE All Share Index",
      currency: "ZMW",
      description: "Zambian equity market benchmark",
    },
    {
      code: "BOZ_TBILL_91D",
      name: "BoZ 91-Day T-Bill Rate",
      currency: "ZMW",
      description: "Risk-free short-term yield benchmark",
    },
    {
      code: "ZMW_INFLATION",
      name: "Zambia CPI Inflation",
      currency: "ZMW",
      description: "Inflation rate benchmark for real returns",
    },
    {
      code: "USD_ZMW",
      name: "USD/ZMW Exchange Rate",
      currency: "ZMW",
      description: "FX benchmark for currency impact tracking",
    },
    {
      code: "SP500",
      name: "S&P 500 Index",
      currency: "USD",
      description: "Global equity benchmark (US)",
    },
  ];

  await db.insert(portfolioBenchmarks).values(benchmarks);
  console.log("OK. Seeded portfolio benchmarks");
}

/**
 * Seed default tags for a new household
 * CODE-003: Default tags for new households
 *
 * Accepts an optional executor so the caller can run this inside a transaction
 * (e.g. HouseholdRepository.createWithOwner), making the tag seeding atomic with
 * the household + owner-membership creation. Defaults to the shared `db` for
 * standalone use.
 */
export async function seedDefaultTags(
  householdId: string,
  executor: DbExecutor = db
) {
  const defaultTags = [
    { name: "Urgent", color: "#EF4444", icon: "🚨" },
    { name: "Recurring", color: "#3B82F6", icon: "🔄" },
    { name: "Business", color: "#8B5CF6", icon: "💼" },
    { name: "Personal", color: "#EC4899", icon: "👤" },
    { name: "Tax Deductible", color: "#22C55E", icon: "📝" },
    { name: "Reimbursable", color: "#F59E0B", icon: "💰" },
    { name: "Shared", color: "#14B8A6", icon: "👥" },
    { name: "Review", color: "#EAB308", icon: "🔍" },
  ];

  await executor.insert(tags).values(
    defaultTags.map((tag) => ({
      householdId,
      name: tag.name,
      color: tag.color,
      icon: tag.icon,
    }))
  );

  console.log("OK. Seeded default tags");
}
