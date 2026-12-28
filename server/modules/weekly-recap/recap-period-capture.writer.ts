import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { householdCalendarDate } from "@shared/household-calendar";
import {
  accounts, householdMembers, households, netWorthSnapshots, transactions,
  userNotificationPreferences, users, weeklyRecapPeriodCaptures,
} from "@shared/schema";
import type { RecapPeriodCaptureSections } from "@shared/weekly-recap";
import { can } from "../../core/authz/capabilities";
import { visibleAccountPredicate, visibleTransactionPredicate } from "../../core/authz/transaction-visibility";
import { ConflictError, ForbiddenError } from "../../core/errors";
import { toMoneyDto } from "../../core/money";
import { db } from "../../db";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { decodeCapturedWorth, projectCapturedWorth } from "../../repositories/CapturedWorthProof";
import { buildDatedFlowFxRateExpr } from "../../repositories/reports/fxRateExpr";
import { effectiveRecapEmail } from "../../repositories/UserNotificationPreferences";
import { logger } from "../../utils/logger";
import { getPostgresError } from "../../utils/postgresError";
import type { TransactionType } from "../../utils/withTransaction";
import {
  assertReportExportVisibility, readReportExportVisibilityRevision, ReportExportVisibilityConflict,
} from "../reports/reportExportVisibility";
import { addDays, parseRecapWeek, recapTimeZone, type RecapWeek } from "./recap-week";

type RecapCaptureSection = RecapPeriodCaptureSections["spending"];
type CaptureRequest = { kind: "explicit" } | { kind: "scheduled"; now: Date; email: string };
const VERSION = 1;
const WRITE_ATTEMPTS = 3;
const unavailable: RecapCaptureSection = { status: "unavailable", reason: "FINANCIAL_DATA_UNAVAILABLE" };

async function readCaptureGrant(tx: TransactionType, householdId: string, userId: string, week: RecapWeek,
  request: CaptureRequest, now: Date) {
  const [household] = await tx.select({
    currency: households.currency, timeZone: households.timeZone, consent: households.aiConsentGiven,
  }).from(households).where(eq(households.id, householdId)).for("share");
  if (!household || week.to >= householdCalendarDate(now, recapTimeZone(household.timeZone))) return null;

  // Hold the recipient and grant rows until commit, including against tombstoning or revocation.
  const [membership] = await tx.select({ role: householdMembers.role }).from(householdMembers)
    .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId))).for("share");
  const [recipient] = await tx.select({
    erasedAt: users.erasedAt, email: users.email, verified: users.emailVerified,
  }).from(users).where(eq(users.id, userId)).for("share");
  if (!recipient || recipient.erasedAt || !membership || !can(membership.role, "financial.read")
    || (request.kind === "explicit" && !can(membership.role, "financial.export"))) {
    if (request.kind === "explicit") throw new ForbiddenError("Weekly recap access denied");
    return null;
  }
  if (!household.currency || !/^[A-Za-z]{3}$/.test(household.currency)) return null;
  const currency = household.currency.toUpperCase();
  if (request.kind === "scheduled") {
    if (!household.consent || !recipient.verified || recipient.email !== request.email) return null;
    const preferences = await tx.select({ emailEnabled: userNotificationPreferences.emailEnabled })
      .from(userNotificationPreferences).where(and(eq(userNotificationPreferences.userId, userId),
        eq(userNotificationPreferences.notificationType, "weekly_recap"))).for("share");
    if (!effectiveRecapEmail(preferences)) return null;
  }
  return { actor: { householdId, userId, role: membership.role }, currency };
}

type SpendingCaptureTotals = {
  current_total: string;
  previous_total: string;
  has_data: boolean;
  unproven_amount: boolean;
  missing_fx: boolean;
  sources: Array<{ transactionId: string; accountId: string }>;
};

async function projectSpending(tx: TransactionType, actor: HouseholdContext, week: RecapWeek, currency: string) {
  const rate = buildDatedFlowFxRateExpr(sql`unit`, currency, sql`on_date`, {
    householdId: actor.householdId, nullOnMissing: true,
  });
  // The capture stores unsliced totals in the parent posting's booked unit.
  const { rows: [totals] } = await tx.execute<SpendingCaptureTotals>(sql`
    WITH scoped AS (
      SELECT ${transactions.id} AS transaction_id, ${transactions.accountId} AS account_id,
        ${transactions.date} AS on_date, ${transactions.amount} AS amount,
        CASE WHEN ${transactions.currency} COLLATE "C" ~ '^[A-Za-z]{3}$'
          THEN upper(${transactions.currency} COLLATE "C") END AS unit
      FROM ${transactions}
      INNER JOIN ${accounts} ON ${accounts.id} = ${transactions.accountId}
        AND ${accounts.householdId} = ${transactions.householdId}
      WHERE ${visibleTransactionPredicate(actor)}
        AND ${transactions.date} BETWEEN ${week.from}::date - 7 AND ${week.to}::date
        AND ${transactions.type} = 'expense' AND ${transactions.isPending} = false
        AND ${transactions.isExcludedFromReports} = false AND ${accounts.hideTransactions} IS NOT TRUE
    ), valued AS (
      SELECT *, ${rate} AS rate FROM scoped
    )
    SELECT COALESCE(SUM(amount * rate) FILTER (WHERE on_date >= ${week.from}::date), 0)::text AS current_total,
      COALESCE(SUM(amount * rate) FILTER (WHERE on_date < ${week.from}::date), 0)::text AS previous_total,
      COALESCE(bool_or(on_date >= ${week.from}::date), false) AS has_data,
      COALESCE(bool_or(unit IS NULL OR amount::text IN ('NaN', 'Infinity', '-Infinity')), false) AS unproven_amount,
      COALESCE(bool_or(rate IS NULL), false) AS missing_fx,
      COALESCE(jsonb_agg(jsonb_build_object('transactionId', transaction_id, 'accountId', account_id)), '[]'::jsonb) AS sources
    FROM valued
  `);
  if (!totals) throw new Error("Weekly recap spending projection did not return totals");
  if (totals.unproven_amount) return unavailable;
  if (totals.missing_fx) return { status: "unavailable", reason: "MISSING_FX_RATE" } satisfies RecapCaptureSection;
  return {
    status: "available",
    facts: { totalMoney: toMoneyDto(totals.current_total, currency), previousMoney: toMoneyDto(totals.previous_total, currency),
      hasData: totals.has_data },
    provenance: { sources: totals.sources.sort((left, right) => left.transactionId.localeCompare(right.transactionId)) },
  } satisfies RecapCaptureSection;
}

async function readWorthPoint(tx: TransactionType, actor: HouseholdContext, { from, to }: RecapWeek) {
  const [row] = await tx.select().from(netWorthSnapshots).where(and(eq(netWorthSnapshots.householdId, actor.householdId),
    gte(netWorthSnapshots.date, from), lte(netWorthSnapshots.date, to))).orderBy(desc(netWorthSnapshots.date)).limit(1);
  const frame = row && decodeCapturedWorth(row);
  if (!frame) return null;
  const accountIds = frame.facts.contributions.map(contribution => contribution.accountId).sort();
  const visible = accountIds.length ? await tx.select({ id: accounts.id }).from(accounts)
    .where(and(inArray(accounts.id, accountIds), visibleAccountPredicate(actor))) : [];
  // Without every source, a household worth total could misrepresent the recipient's dated value.
  if (visible.length !== accountIds.length) return null;
  return { point: projectCapturedWorth(frame, new Set(visible.map(account => account.id))),
    source: { snapshotId: frame.row.id, captureId: frame.facts.captureId, accountIds } };
}

async function projectWorth(tx: TransactionType, actor: HouseholdContext, week: RecapWeek): Promise<RecapCaptureSection> {
  const current = await readWorthPoint(tx, actor, week);
  if (!current) return unavailable;
  const prior = await readWorthPoint(tx, actor, { from: addDays(week.from, -7), to: addDays(week.from, -1) });
  const previous = prior?.point.currency === current.point.currency ? prior : null;
  return {
    status: "available",
    facts: {
      currentMoney: toMoneyDto(current.point.money), asOf: current.point.date,
      previousMoney: previous ? toMoneyDto(previous.point.money) : null, previousAsOf: previous?.point.date ?? null,
    },
    provenance: { sources: previous ? [current.source, previous.source] : [current.source] },
  };
}

/**
 * The financial dates belong to this capture. The scheduled delivery ledger keeps its own key.
 * True means the week is saved without spending: a caller that then reads live spending calls
 * again, because the missing rate arrived between the two reads.
 */
export async function captureRecapPeriod(householdId: string, userId: string, week: RecapWeek,
  request: CaptureRequest): Promise<boolean> {
  if (!parseRecapWeek(week.from, week.to)) return false;
  const now = request.kind === "scheduled" ? request.now : new Date();
  const captures = weeklyRecapPeriodCaptures;
  const identity = { householdId, recipientUserId: userId, periodStart: week.from, periodEnd: week.to, version: VERSION };

  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    try {
      return await db.transaction(async tx => {
        const grant = await readCaptureGrant(tx, householdId, userId, week, request, now);
        if (!grant) return false;
        const saved = and(
          eq(captures.householdId, householdId), eq(captures.recipientUserId, userId), eq(captures.periodStart, week.from),
          eq(captures.periodEnd, week.to), eq(captures.version, VERSION),
        );
        const [existing] = await tx.select({ sections: captures.sections, reportingCurrency: captures.reportingCurrency })
          .from(captures).where(saved);
        // Captured figures never change. Spending that could not be captured holds none, so a later attempt may fill it.
        if (existing && existing.sections.spending.status !== "unavailable") return false;

        const revision = await readReportExportVisibilityRevision(tx, householdId);
        const spending = await projectSpending(tx, grant.actor, week, existing?.reportingCurrency ?? grant.currency);
        if (existing) {
          if (spending.status === "unavailable") return true;
          await assertReportExportVisibility(tx, householdId, revision);
          // The row keeps its currency, its time and its net worth; the filled spending records its own time.
          const provenance = { ...spending.provenance, capturedAt: new Date().toISOString() };
          await tx.update(captures).set({
            sections: { ...existing.sections, spending: { ...spending, provenance } },
          }).where(saved);
          return false;
        }
        const netWorth = await projectWorth(tx, grant.actor, week);
        await assertReportExportVisibility(tx, householdId, revision);
        // Optional sections need their own completed-period source proof.
        await tx.insert(captures).values({
          ...identity, reportingCurrency: grant.currency, sections: { spending, netWorth },
        }).onConflictDoNothing({
          target: [captures.recipientUserId, captures.householdId, captures.periodStart, captures.periodEnd, captures.version],
        });
        return spending.status === "unavailable";
      }, { isolationLevel: "repeatable read" });
    } catch (error) {
      if (error instanceof ForbiddenError) throw error;
      const code = getPostgresError(error)?.code;
      if (error instanceof ReportExportVisibilityConflict || code === "40001" || code === "40P01") continue;
      const message = "Could not store weekly recap capture";
      logger.error(message, { error: { name: code ? "DatabaseError" : "Error", code }, attempt: attempt + 1 });
      // A driver cause could make the HTTP middleware classify this write fault as invalid input.
      throw new Error(message);
    }
  }
  throw new ConflictError("Weekly recap sources changed. Retry generation.");
}
