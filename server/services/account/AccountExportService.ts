/**
 * Account Export Service
 *
 * Handles CSV export/import operations for accounts.
 * Split from AccountReportingService to maintain LOC limits.
 *
 * @module services/account/AccountExportService
 */

import { and, eq } from "drizzle-orm";
import { accounts } from "@shared/schema";
import { Money } from "../../core/money";
import { csvNumber, sanitizeCsvRow } from "../../core/csv";
import { lockAccountHousehold, lockAccountMembers, requireAccountWriter } from "../../repositories/AccountCreationGrant";
import { requireVisibleLockedAccount } from "../../repositories/AccountCustodyGuard";
import { accountSnapshotRepository } from "../../repositories/AccountSnapshotRepository";
import { withTransaction } from "../../utils/withTransaction";
import { NotFoundError, ValidationError } from "../../utils/errorHandler";
import { logger } from "../../utils/logger";
import { businessAuditService } from "../BusinessAuditService";
import { publishAccountBalanceHistoryCsv } from "../../repositories/AccountBalanceHistoryRead";
import { publishAccountSummaryCsv } from "../../repositories/AccountSummaryRead";
import { accountBalanceHistoryToday } from "./accountBalanceHistoryCalendar";

/**
 * Export accounts summary as CSV
 * Uses sanitized CSV output per TODO-008
 */
export function exportSummary(householdId: string, userId: string): Promise<string> {
  return publishAccountSummaryCsv(householdId, userId, summaryCsv);
}

function summaryCsv({ accounts, summary }: Parameters<Parameters<typeof publishAccountSummaryCsv>[2]>[0]): string {
  const lines: string[] = [];
  lines.push("Account Name,Type,Institution,Balance,Currency,Is Asset");

  for (const account of accounts) {
    lines.push(
      sanitizeCsvRow([
        account.name,
        account.type,
        account.institution || "",
        csvNumber(account.balance),
        account.currency,
        account.isAsset,
      ]),
    );
  }

  lines.push("");
  // Totals sit under Balance and their currency under Currency, like the rows above.
  for (const [label, amount] of [
    ["Total Assets", summary.totalAssets],
    ["Total Liabilities", summary.totalLiabilities],
    ["Net Worth", summary.netWorth],
  ] as const) {
    lines.push(sanitizeCsvRow([label, "", "", csvNumber(amount), summary.currency]));
  }
  lines.push(sanitizeCsvRow(["Scope", "Visible account-linked wealth"]));
  lines.push(sanitizeCsvRow(["Base Currency", summary.currency]));
  lines.push(sanitizeCsvRow(["Valuation Date", summary.valuationDate]));
  lines.push(sanitizeCsvRow(["FX Coverage", "The household's own rate for the date, else a trusted same-day observation; older balance-rate policy unresolved"]));
  lines.push(sanitizeCsvRow(["Coverage", "Legacy instruments without proven account access are not included"]));

  return lines.join("\n");
}

/**
 * Export balance history as CSV
 * Uses sanitized CSV output per TODO-008
 */
export function exportBalanceHistory(accountId: string, householdId: string, userId: string): Promise<string> {
  return publishAccountBalanceHistoryCsv(accountId, householdId, userId, history =>
    ["Date,Amount", ...history.map(entry => sanitizeCsvRow([entry.date, csvNumber(entry.balance)]))].join("\n"));
}

/**
 * Import balance history from parsed CSV data
 */
export async function importBalanceHistory(
  accountId: string,
  data: { date: string; amount: string }[],
  householdId: string,
  userId: string,
  ipAddress?: string,
): Promise<{ imported: number }> {
  // NEW-32: the snapshots and their one audit row commit together.
  const imported = await withTransaction(async (tx) => {
    await lockAccountHousehold(tx, householdId);
    const members = await lockAccountMembers(tx, householdId, userId);
    requireAccountWriter(members, userId);

    // SHARE keeps custody and audit metadata stable, and is compatible with
    // the snapshot worker's account SHARE lock after its snapshot upserts.
    const [account] = await tx.select().from(accounts)
      .where(and(eq(accounts.id, accountId), eq(accounts.householdId, householdId)))
      .for("share");
    if (!account) throw new NotFoundError("Account not found");
    // requireAccountWriter matched this member on the lower-cased caller id.
    requireVisibleLockedAccount(account, userId.toLowerCase());

    const dates = data.map((d) => d.date);
    if (new Set(dates).size !== dates.length) {
      throw new ValidationError("Duplicate dates found in import data", [
        { field: "dates", message: "Each date must be unique" },
      ]);
    }

    const today = await accountBalanceHistoryToday(tx, householdId);
    const futureDates = dates.filter((date) => date > today);
    if (futureDates.length) {
      throw new ValidationError("Future dates are not supported", [
        { field: "dates", message: `Found future dates: ${futureDates.join(", ")}` },
      ]);
    }
    // Concurrent imports can share the account lock. Acquire overlapping
    // snapshot rows in the same order regardless of the input row order.
    const snapshots = data.map((d) => ({ date: d.date, balance: d.amount }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const count = await accountSnapshotRepository.importBalanceSnapshots(accountId, snapshots, tx);
    await businessAuditService.logCreate({
      tx,
      householdId: account.isPrivate ? null : account.householdId,
      userId,
      entityType: "balance_history_import",
      entityId: accountId,
      newValue: {
        accountId,
        accountName: account.name,
        imported: count,
        dateRange: {
          start: snapshots[0]?.date ?? null,
          end: snapshots.at(-1)?.date ?? null,
        },
      },
      ipAddress,
    });
    return count;
  });

  logger.info("Imported balance history", {
    accountId,
    householdId,
    count: imported,
  });

  return { imported };
}

/**
 * Helper to calculate start date from date range string
 * TODO-013: Added 1w date range support
 */
export function getStartDateFromRange(dateRange: string): Date {
  const now = new Date();
  switch (dateRange) {
    case "1w":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7);
    case "1m":
      return new Date(now.getFullYear(), now.getMonth() - 1, now.getDate());
    case "3m":
      return new Date(now.getFullYear(), now.getMonth() - 3, now.getDate());
    case "6m":
      return new Date(now.getFullYear(), now.getMonth() - 6, now.getDate());
    case "ytd":
      return new Date(now.getFullYear(), 0, 1);
    case "1y":
      return new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());
    case "all":
    default:
      return new Date(2000, 0, 1); // Far past date
  }
}
