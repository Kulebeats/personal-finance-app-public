import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { isCanonicalImportDate } from "@shared/import-date";
import { accounts, netWorthSnapshots, transactions, weeklyRecapPeriodCaptures } from "@shared/schema";
import type { NetWorthData, RecapHistorySpending, WeeklyRecapHistoryData } from "@shared/weekly-recap";
import { visibleAccountPredicate, visibleTransactionPredicate } from "../../core/authz/transaction-visibility";
import { Money, toMoneyDto } from "../../core/money";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { decodeCapturedWorth } from "../../repositories/CapturedWorthProof";
import type { TransactionType } from "../../utils/withTransaction";
import { addDays, parseRecapWeek, type RecapWeek } from "./recap-week";

const currency = z.string().length(3).regex(/^[A-Z]{3}$/);
const amount = z.string().regex(/^-?(?:0|[1-9][0-9]{0,29})\.[0-9]{2}$(?![\s\S])/);
const money = z.object({ amount, currency });
const uuid = z.string().length(36).regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const date = z.string().refine(isCanonicalImportDate);
const snapshotGeneration = z.object({ captureId: uuid });

const captureSections = z.object({ spending: z.unknown(), netWorth: z.unknown() });
const spendingCapture = z.object({
  status: z.literal("available"),
  facts: z.object({ totalMoney: money, previousMoney: money, hasData: z.boolean() }),
  provenance: z.object({ sources: z.array(z.object({ transactionId: uuid, accountId: uuid })) }),
});
const worthCapture = z.object({
  status: z.literal("available"),
  facts: z.object({ currentMoney: money, asOf: date, previousMoney: money.nullable(), previousAsOf: date.nullable() }),
  provenance: z.object({ sources: z.array(z.object({
    snapshotId: uuid, captureId: uuid, accountIds: z.array(uuid),
  })).min(1).max(2) }),
});

export const unavailableHistorySpending: RecapHistorySpending = {
  spending: null, spendingMoney: null, spendingUnavailableReason: "FINANCIAL_DATA_UNAVAILABLE",
};
export const unavailableHistoryWorth: NetWorthData = {
  status: "unavailable", currency: null, asOf: null, previousAsOf: null,
  current: null, previous: null, change: null, changePercent: null,
  currentMoney: null, previousMoney: null, changeMoney: null, trend: null, series: [],
};

async function readSpending(tx: TransactionType, actor: HouseholdContext, input: unknown, unit: string): Promise<RecapHistorySpending> {
  const parsed = spendingCapture.safeParse(input);
  // An unavailable v1 section has no sources with which to authorize its precise failure reason.
  if (!parsed.success) return unavailableHistorySpending;
  const { facts: { totalMoney, previousMoney, hasData }, provenance: { sources } } = parsed.data;
  if (totalMoney.currency !== unit || previousMoney.currency !== unit
    || (!hasData && Number(totalMoney.amount) !== 0)
    || (!sources.length && (hasData || Number(previousMoney.amount) !== 0))
    || new Set(sources.map(source => source.transactionId)).size !== sources.length) {
    return unavailableHistorySpending;
  }

  if (sources.length) {
    const { rows } = await tx.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM jsonb_to_recordset(${JSON.stringify(sources)}::jsonb) AS source("transactionId" uuid, "accountId" uuid)
      JOIN ${transactions} ON ${transactions.id} = source."transactionId" AND ${transactions.accountId} = source."accountId"
      JOIN ${accounts} ON ${accounts.id} = source."accountId" AND ${accounts.householdId} = ${transactions.householdId}
      WHERE ${visibleTransactionPredicate(actor)} AND ${accounts.hideTransactions} IS NOT TRUE
    `);
    if (rows[0]?.count !== sources.length) return unavailableHistorySpending;
  }
  return { spending: Number(totalMoney.amount), spendingMoney: totalMoney };
}

async function readWorth(tx: TransactionType, actor: HouseholdContext, input: unknown, week: RecapWeek): Promise<NetWorthData> {
  const parsed = worthCapture.safeParse(input);
  if (!parsed.success) return unavailableHistoryWorth;
  const { facts: { currentMoney, asOf, previousMoney, previousAsOf }, provenance: { sources } } = parsed.data;
  const [currentSource, previousSource] = sources;
  if (asOf < week.from || asOf > week.to || Boolean(previousMoney) !== Boolean(previousAsOf)
    || Boolean(previousMoney) !== Boolean(previousSource)
    || (previousMoney && (previousMoney.currency !== currentMoney.currency
      || !previousAsOf || previousAsOf < addDays(week.from, -7) || previousAsOf >= week.from))
    || (previousSource && previousSource.snapshotId === currentSource.snapshotId)
    || sources.some(source => new Set(source.accountIds).size !== source.accountIds.length)
    || (!currentSource.accountIds.length && Number(currentMoney.amount) !== 0)
    || (previousSource && !previousSource.accountIds.length && Number(previousMoney?.amount) !== 0)) {
    return unavailableHistoryWorth;
  }

  // The daily row identity and date bind the source. With the original
  // generation still present, verify its amount and complete source inventory.
  // A replacement generation supplies neither values nor accounts for the recap.
  const snapshots = await tx.select().from(netWorthSnapshots)
    .where(and(eq(netWorthSnapshots.householdId, actor.householdId),
      inArray(netWorthSnapshots.id, sources.map(source => source.snapshotId))));
  const byId = new Map(snapshots.map(snapshot => [snapshot.id, snapshot]));
  for (const [index, source] of sources.entries()) {
    const expectedDate = index === 0 ? asOf : previousAsOf;
    const expectedMoney = index === 0 ? currentMoney : previousMoney;
    const snapshot = byId.get(source.snapshotId);
    if (!snapshot || snapshot.date !== expectedDate || !expectedMoney) return unavailableHistoryWorth;
    const generation = snapshotGeneration.safeParse(snapshot.provenance);
    if (!generation.success) return unavailableHistoryWorth;
    if (generation.data.captureId !== source.captureId) continue;
    const frame = decodeCapturedWorth(snapshot);
    if (!frame || snapshot.currency !== expectedMoney.currency || toMoneyDto(snapshot.netWorth, snapshot.currency).amount !== expectedMoney.amount
      || frame.facts.contributions.length !== source.accountIds.length
      || !frame.facts.contributions.every(item => source.accountIds.includes(item.accountId))) {
      return unavailableHistoryWorth;
    }
  }

  const accountIds = [...new Set(sources.flatMap(source => source.accountIds))];
  if (accountIds.length) {
    const visible = await tx.select({ id: accounts.id }).from(accounts)
      .where(and(inArray(accounts.id, accountIds), visibleAccountPredicate(actor)));
    if (visible.length !== accountIds.length) return unavailableHistoryWorth;
  }

  const current = new Money(currentMoney.amount, currentMoney.currency);
  const prior = previousMoney && new Money(previousMoney.amount, previousMoney.currency);
  const change = prior ? current.subtract(prior) : null;
  const percent = change && prior && !prior.isZero()
    ? change.divide(prior.abs().toString()).multiply("100").amount.toDecimalPlaces(2).toNumber() : null;
  return {
    status: prior ? "available" : "partial",
    currency: currentMoney.currency, asOf, previousAsOf,
    current: current.toNumber(), previous: prior?.toNumber() ?? null, change: change?.toNumber() ?? null,
    currentMoney, previousMoney, changeMoney: change ? toMoneyDto(change) : null,
    changePercent: percent, trend: change ? change.isZero() ? "steady" : change.isNegative() ? "down" : "up" : null,
    series: [{ date: asOf, value: current.toNumber(), currency: currentMoney.currency }],
  };
}

export async function readCapturedRecapHistory(
  tx: TransactionType, actor: HouseholdContext, earliestDate: string, today: string,
): Promise<WeeklyRecapHistoryData["history"]> {
  const table = weeklyRecapPeriodCaptures;
  const rows = await tx.select().from(table).where(and(
    eq(table.householdId, actor.householdId), eq(table.recipientUserId, actor.userId), eq(table.version, 1),
    gte(table.periodEnd, earliestDate), lt(table.periodEnd, today),
  ));
  const history: WeeklyRecapHistoryData["history"] = [];
  for (const row of rows) {
    const week = parseRecapWeek(row.periodStart, row.periodEnd);
    if (!week) continue;
    const sections = captureSections.safeParse(row.sections);
    const spending = sections.success && currency.safeParse(row.reportingCurrency).success
      ? await readSpending(tx, actor, sections.data.spending, row.reportingCurrency) : unavailableHistorySpending;
    const netWorth = sections.success ? await readWorth(tx, actor, sections.data.netWorth, week) : unavailableHistoryWorth;
    history.push({ weekStart: week.from, weekEnd: week.to, summary: { netWorth, ...spending } });
  }
  return history;
}
