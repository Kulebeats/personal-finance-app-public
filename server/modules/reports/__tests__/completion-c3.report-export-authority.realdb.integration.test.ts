import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { Client } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { BudgetRecalculationApplyInput } from "@shared/budget-recalculation-apply";
import type { BudgetRecalculationPreview } from "@shared/budget-recalculation-preview";
import {
  accounts, auditLogs, budgetPeriods, budgets, categories, categoryGroups, dataExports, fxRates,
  householdMembers, households, merchants, netWorthSnapshots, recurringTransactions, transactions, users,
} from "@shared/schema";
import { db, pool } from "../../../db";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { snapshotWorker } from "../../../jobs/snapshotWorker";
import { decodeCapturedWorth } from "../../../repositories/CapturedWorthProof";
import { resolvedDatedFlowFxRate } from "../../../repositories/fx/resolvedFxRate";
import { TransactionReportDenominationUnavailable } from "../../../repositories/reports/TransactionReportRepository";
import { calendarClock } from "../../../services/householdCalendarToday";
import {
  createFXRateRepository, createFXRateService, setGlobalFXService,
} from "../../../core/calculations";
import { CalculationError } from "../../../core/calculations/errors";
import {
  a, b, actors, ids, resetAccountsAndMembership, roles, stop, type Role,
} from "../../tags/__tests__/completion-r04.tags.fixture";
import * as reportExportAuthority from "../reportExportAuthority";
import type { ExportReportInput } from "../reports.validation";
import { reportsExportService } from "../reports.export.service";

const reportTypes = ["spending", "cashflow", "budget", "networth"] as const;
type ReportType = (typeof reportTypes)[number];
const deniedRoles = ["view_only", "professional"] as const;
const populatedRoles = ["member", ...deniedRoles] as const;
const password = "SyntheticC3ReportExport123!";
const first = "2026-10-01", last = "2026-10-31";
const groupId = randomUUID(), categoryId = randomUUID(), budgetId = randomUUID();
const accountIds = new Map(populatedRoles.map(role => [role, randomUUID()]));
// Capture every identity before any insert or assertion, including partial setup.
const plannedActors = [...roles, "outsider" as const].map(role => {
  const id = randomUUID();
  return { role, id, email: `c3-report-export-${id}@example.invalid`,
    householdId: role === "outsider" ? b : a };
});
const observedExportIds = new Set<string>();
const auditFaults = new Set<string>();
let app: Awaited<ReturnType<typeof getTestApp>>;

function input(reportType: ReportType): ExportReportInput {
  return { reportType, format: "csv", startDate: first, endDate: last,
    scope: "mine", interval: "month", groupBy: "category", includePending: false,
    includeTransfers: false, includeCharts: false, includeForecast: false, forecastMonths: 3 };
}
const signed = (test: request.Test, role: Role = "member") => test.set("Cookie", actors.get(role)!.cookie);
const metadata = (id: string) => signed(request(app).get(`/api/reports/exports/${id}`));
const download = (id: string) => signed(request(app).get(`/api/reports/exports/${id}?download=true`));

async function loginActor(role: Role | "outsider") {
  const actor = plannedActors.find(candidate => candidate.role === role)!;
  const login = await request(app).post("/api/auth/login").send({ email: actor.email, password });
  const cookie = (login.headers["set-cookie"] as unknown as string[] | undefined)?.join("; ") ?? "";
  actors.set(role, { id: actor.id, cookie });
  expect(login.status).toBe(200);
  expect(decodeURIComponent(cookie.split(";")[0])).toMatch(/^connect\.sid=s:/);
  expect(login.body.data.user).toMatchObject({ id: actor.id, emailVerified: true });
}

async function create(reportType: ReportType, role: Role = "member") {
  const response = await signed(request(app).post("/api/reports/exports"), role).send(input(reportType));
  const id: unknown = response.body.data?.id;
  if (typeof id === "string") observedExportIds.add(id);
  return response;
}

async function exportState(userId: string) {
  return {
    jobs: (await pool.query("SELECT * FROM data_exports WHERE household_id=$1 AND user_id=$2 ORDER BY id", [a, userId])).rows,
    // A legitimate DENIED/security audit is allowed. These are publication effects.
    publicationAudits: (await pool.query(`SELECT * FROM audit_logs
      WHERE user_id=$1 AND entity_type='data_export' AND action IN ('CREATE','PROCESS') ORDER BY id`, [userId])).rows,
    accounts: await db.select().from(accounts).where(eq(accounts.householdId, a)).orderBy(accounts.id),
    transactions: await db.select().from(transactions).where(eq(transactions.householdId, a)).orderBy(transactions.id),
    budgets: await db.select().from(budgets).where(eq(budgets.householdId, a)).orderBy(budgets.id),
  };
}

function observation(phase: string, reportType: ReportType, role: Role, response: request.Response) {
  return { phase, reportType, role, status: response.status,
    errorCode: response.body.error?.code ?? null,
    responseExportId: response.body.data?.id ?? null,
    responseExportStatus: response.body.data?.status ?? null,
    contentType: response.headers["content-type"] ?? null,
    attachment: response.headers["content-disposition"] ?? null,
    responseBytes: Buffer.byteLength(response.text ?? "") };
}

async function memberArtifact(reportType: ReportType) {
  const response = await create(reportType);
  console.info(JSON.stringify({ reportExportAuthority: observation("member-create", reportType, "member", response) }));
  expect(response.status).toBe(200);
  const item = response.body.data;
  expect(item).toMatchObject({ userId: actors.get("member")!.id, householdId: a,
    exportType: reportType, fileFormat: "csv", status: "completed",
    dateRangeStart: first, dateRangeEnd: last, parameters: { ...input(reportType) } });
  expect(item.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(item.fileUrl).toBe(`/api/reports/exports/${item.id}?download=true`);
  expect(item.recordCount).toBeGreaterThan(0);
  return item.id as string;
}

const headers: Record<ReportType, string> = {
  spending: "groupBy,label,amount,currency,percent",
  cashflow: "periodStart,periodEnd,income,expenses,savings,debt,savingsRate,currency,dataType",
  budget: "period,category,budgeted,actual,variance,variancePercent,status,currency",
  networth: "date,netWorth,assets,liabilities,currency",
};
function assertMemberCsv(response: request.Response, reportType: ReportType,
  spending: { groupBy: "category" | "categoryGroup"; label: string } = {
    groupBy: "category", label: "Synthetic export groceries",
  }) {
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toContain("text/csv");
  expect(response.headers["content-disposition"]).toContain("attachment;");
  // Inspect plain text only; never execute exported spreadsheet content.
  const lines = response.text.trim().split(/\r?\n/);
  expect(lines[0]).toBe(headers[reportType]);
  expect(lines.length).toBeGreaterThan(1);
  expect(response.text).toContain("ZMW");
  if (reportType === "spending") expect(response.text).toContain(`${spending.groupBy},${spending.label},`);
  if (reportType === "budget") expect(response.text).toContain("Synthetic export groceries");
}

async function cleanExports() {
  const actorIds = plannedActors.map(actor => actor.id);
  // Resolve even a persisted job whose failed response never returned its ID.
  const owned = await db.select({ id: dataExports.id }).from(dataExports).where(and(
    eq(dataExports.householdId, a), inArray(dataExports.userId, actorIds),
  ));
  for (const { id } of owned) observedExportIds.add(id);
  if (observedExportIds.size) await db.delete(dataExports).where(and(
    eq(dataExports.householdId, a), inArray(dataExports.userId, actorIds),
    inArray(dataExports.id, [...observedExportIds]),
  ));
}

async function dropAuditFault(name: string) {
  await pool.query(`DROP TRIGGER IF EXISTS "${name}" ON public.audit_logs`);
  await pool.query(`DROP FUNCTION IF EXISTS public."${name}"()`);
  await pool.query(`DROP SEQUENCE IF EXISTS public."${name}"`);
  const remaining = await pool.query(`
    SELECT 'trigger' AS kind FROM pg_catalog.pg_trigger
      WHERE tgname=$1 AND tgrelid='public.audit_logs'::regclass
    UNION ALL SELECT 'function' FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname=$1 AND p.pronargs=0
    UNION ALL SELECT 'sequence' FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=$1 AND c.relkind='S'`, [name]);
  expect(remaining.rows).toEqual([]);
  auditFaults.delete(name);
}

async function installAuditFault(reportType: ReportType, action: "CREATE" | "PROCESS", artifactId?: string, legacy = false) {
  if (auditFaults.size !== 0) throw new Error("Previous export audit fault cleanup is incomplete");
  const name = `c3_report_audit_${randomUUID().replaceAll("-", "")}`;
  const userId = actors.get("member")!.id;
  const typeKey = action === "CREATE" ? "reportType" : "exportType";
  auditFaults.add(name);
  try {
    await pool.query(`
      CREATE SEQUENCE public."${name}";
      CREATE FUNCTION public."${name}"() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
      DECLARE job public.data_exports%ROWTYPE;
      BEGIN
        IF NEW.details->>'${typeKey}' IS DISTINCT FROM '${reportType}' THEN RETURN NEW; END IF;
        ${artifactId ? `IF NEW.entity_id IS DISTINCT FROM '${artifactId}'::uuid THEN RETURN NEW; END IF;` : ""}
        SELECT * INTO job FROM public.data_exports WHERE id=NEW.entity_id
          AND user_id='${userId}'::uuid AND household_id='${a}'::uuid AND export_type='${reportType}'
          ${artifactId ? `AND id='${artifactId}'::uuid` : ""};
        IF NOT FOUND THEN RAISE EXCEPTION 'Synthetic export audit ownership precondition failed'; END IF;
        IF job.status IS DISTINCT FROM 'completed' OR job.file_format IS DISTINCT FROM 'csv'
          OR job.record_count IS NULL OR job.record_count<=0
          OR job.file_url IS DISTINCT FROM ('/api/reports/exports/' || job.id::text || '?download=true')
          OR job.date_range_start IS DISTINCT FROM '${first}'::date OR job.date_range_end IS DISTINCT FROM '${last}'::date
          OR NEW.details->>'recordCount' IS DISTINCT FROM job.record_count::text
          OR ${legacy ? "job.parameters IS NOT NULL" : "job.parameters IS NULL OR job.parameters->>'scope' IS DISTINCT FROM 'mine'"}
          OR NOT EXISTS (SELECT 1 FROM public.audit_logs WHERE id=NEW.id AND entity_id=job.id)
        THEN RAISE EXCEPTION 'Synthetic export completion precondition failed'; END IF;
        -- A sequence advancement survives rollback and witnesses this actual deferred INSERT.
        PERFORM nextval('public."${name}"');
        RAISE EXCEPTION 'Synthetic mandatory export audit failure' USING ERRCODE='23514';
      END; $body$;
      CREATE CONSTRAINT TRIGGER "${name}" AFTER INSERT ON public.audit_logs DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.user_id='${userId}'::uuid AND NEW.action='${action}' AND NEW.entity_type='data_export')
        EXECUTE FUNCTION public."${name}"();
    `);
    return name;
  } catch (error) {
    await dropAuditFault(name);
    throw error;
  }
}

async function auditFaultWitness(name: string) {
  const result = await pool.query<{ is_called: boolean; last_value: string }>(
    `SELECT is_called,last_value::text FROM public."${name}"`);
  return result.rows[0];
}

describe("C3-13 signed non-transaction financial export capability", () => {
  beforeAll(async () => {
    // Reuse the R04 six-role fixture's identities, reset and cleanup contract.
    // Its native setup is repeated here so IDs are tracked before login assertions.
    for (const actor of plannedActors) actors.set(actor.role, { id: actor.id, cookie: "" });
    app = await getTestApp();
    // The test app omits startup's FX wiring. Use the real repository/service;
    // every seeded denomination is native ZMW, so no quote or provider is needed.
    setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates), {
      cacheTtlSeconds: 300, baseCurrency: "ZMW", fallbackDays: 30,
    }));
    await db.insert(households).values([
      { id: a, name: "Synthetic report export A", currency: "ZMW" },
      { id: b, name: "Synthetic report export B", currency: "ZMW" },
    ]);
    const passwordHash = await hashPassword(password);
    for (const actor of plannedActors) {
      await db.insert(users).values({ id: actor.id, email: actor.email, username: `c3-export-${actor.id}`,
        passwordHash, emailVerified: true, timezone: "Africa/Lusaka" });
      await db.insert(householdMembers).values({ householdId: actor.householdId, userId: actor.id,
        role: actor.role === "outsider" ? "owner" : actor.role });
      await loginActor(actor.role);
    }
  }, 30_000);

  beforeEach(async () => {
    await cleanExports();
    await resetAccountsAndMembership();
    await db.delete(budgets).where(eq(budgets.id, budgetId));
    await db.delete(categories).where(eq(categories.id, categoryId));
    await db.delete(categoryGroups).where(eq(categoryGroups.id, groupId));
    await db.insert(categoryGroups).values({ id: groupId, householdId: a, name: "Synthetic export expenses",
      type: "expenses", budgetMode: "by_category", displayOrder: 0 });
    await db.insert(categories).values({ id: categoryId, householdId: a, groupId,
      name: "Synthetic export groceries", includeInBudget: true, displayOrder: 0 });
    await db.insert(budgets).values({ id: budgetId, householdId: a, categoryId,
      name: "Synthetic export groceries", amount: "100.00", currency: "ZMW" });
    for (const role of populatedRoles) {
      const userId = actors.get(role)!.id, accountId = accountIds.get(role)!;
      await db.insert(accounts).values({ id: accountId, householdId: a, ownerUserId: userId,
        name: `Synthetic ${role} export account`, type: "checking", currency: "ZMW",
        initialBalance: "100.00", balance: "80.00", isPrivate: true });
      await db.insert(transactions).values({ householdId: a, accountId, ownerUserId: userId, categoryId,
        name: "Synthetic own posted groceries", amount: "20.00", currency: "ZMW", type: "expense",
        date: "2026-10-15", isPrivate: true, isPending: false, isExcludedFromReports: false });
    }
  });

  afterAll(async () => {
    try {
      for (const name of [...auditFaults]) await dropAuditFault(name);
      const cleanupIds = new Set<string>(plannedActors.map(actor => actor.id));
      const emails = plannedActors.map(actor => actor.email);
      const persisted = await pool.query<{ id: string }>("SELECT id FROM users WHERE email=ANY($1::text[])", [emails]);
      for (const { id } of persisted.rows) cleanupIds.add(id);
      await cleanExports();
      const actorIds = [...cleanupIds];
      await pool.query(`DELETE FROM outbox_events WHERE household_id=ANY($1::uuid[])
        OR payload->>'userId'=ANY($2::text[]) OR lower(payload->>'recipient')=ANY($3::text[])`, [[a, b], actorIds, emails]);
      await pool.query("DELETE FROM security_audit_logs WHERE user_id=ANY($1::uuid[]) OR target_user_id=ANY($1::uuid[])", [actorIds]);
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\'=ANY($1::text[]) OR sess->>\'mfaPendingUserId\'=ANY($1::text[])', [actorIds]);
      await pool.query("DELETE FROM user_sessions WHERE user_id=ANY($1::uuid[])", [actorIds]);
    } finally {
      // Existing R04 stop deletes owned transactions/audits, the exact two generated
      // households (cascading business rows), actor sessions and users. Reports build
      // CSV in memory and persist only route URLs; this suite creates no disk files.
      await stop();
    }
  });

  it("shares aggregate export metadata with owners and admins while keeping the creator's filters and count private", async () => {
    const userId = actors.get("member")!.id;
    const terms = { ...input("spending"), accountId: accountIds.get("member")!, search: "Synthetic own posted groceries" };
    const created = await signed(request(app).post("/api/reports/exports")).send(terms).expect(200);
    const id: unknown = created.body.data?.id;
    if (typeof id !== "string") throw new Error("Fixture export did not return an ID");
    observedExportIds.add(id);
    expect(created.body.data).toMatchObject({ status: "completed", recordCount: 1, parameters: terms });

    const artifact = {
      id, userId, householdId: a, exportType: "spending", fileFormat: "csv",
      fileUrl: `/api/reports/exports/${id}?download=true`,
      dateRangeStart: first, dateRangeEnd: last, status: "completed", createdAt: created.body.data.createdAt,
    };
    for (const role of ["member", "owner", "admin"] as const) {
      const expected = { ...artifact, recordCount: role === "member" ? 1 : null,
        parameters: role === "member" ? created.body.data.parameters : null };
      const detail = await signed(request(app).get(`/api/reports/exports/${id}`), role).expect(200);
      expect(detail.body).toEqual({ success: true, data: expected });
      const list = await signed(request(app).get("/api/reports/exports?status=completed"), role).expect(200);
      expect(list.body).toEqual({ success: true, data: { exports: [expected] } });
    }
  }, 15_000);

  it("keeps a selected merchant view creator-only while a legacy null-parameter spending export stays available", async () => {
    const memberId = actors.get("member")!.id;
    const legacyId = await memberArtifact("spending");
    await db.update(dataExports).set({ parameters: null, createdAt: new Date(`${first}T00:00:00Z`) }).where(and(
      eq(dataExports.id, legacyId), eq(dataExports.householdId, a), eq(dataExports.userId, memberId),
    ));
    await db.insert(transactions).values({ householdId: a, accountId: ids.sharedAccount, ownerUserId: null,
      categoryId, name: "Synthetic shared posted groceries", amount: "35.00", currency: "ZMW", type: "expense",
      date: "2026-10-16", isPrivate: false, isPending: false });

    const merchantViewIds = ["no-merchant"];
    const created = await signed(request(app).post("/api/reports/exports")).send({
      ...input("spending"), groupBy: "merchant", limit: "10", merchantViewIds,
    }).expect(200);
    const id: unknown = created.body.data?.id;
    if (typeof id !== "string") throw new Error("Merchant view export did not return an ID");
    observedExportIds.add(id);
    expect(created.body.data).toMatchObject({ id, userId: memberId, recordCount: 1, status: "completed",
      parameters: { groupBy: "merchant", scope: "mine", limit: 10, merchantViewIds } });
    expect((await metadata(id).expect(200)).body.data.parameters.merchantViewIds).toEqual(merchantViewIds);
    const mine = await signed(request(app).get("/api/reports/exports?limit=1")).expect(200);
    expect(mine.body.data.exports.map((item: { id: string }) => item.id)).toEqual([id]);
    const csv = await download(id).expect(200);
    expect(parse<Record<string, string>>(csv.text, { columns: true, skip_empty_lines: true })).toMatchObject([
      { groupBy: "merchant", label: "No merchant", amount: "20.00", currency: "ZMW" },
    ]);

    const publicationState = async () => ({
      records: await db.select().from(dataExports).where(eq(dataExports.id, id)),
      processAudits: await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, id),
        eq(auditLogs.entityType, "data_export"), eq(auditLogs.action, "PROCESS"))),
    });
    const before = await publicationState();
    expect(before.processAudits).toMatchObject([{ householdId: a, userId: memberId, entityId: id }]);
    const adminList = await signed(request(app).get("/api/reports/exports?limit=1"), "admin").expect(200);
    expect(adminList.body.data.exports).toMatchObject([{ id: legacyId, parameters: null, recordCount: null }]);
    const hiddenDetail = await signed(request(app).get(`/api/reports/exports/${id}`), "admin").expect(404);
    const hiddenDownload = await signed(request(app).get(`/api/reports/exports/${id}?download=true`), "admin").expect(404);
    const missing = await signed(request(app).get(`/api/reports/exports/${randomUUID()}`), "admin").expect(404);
    expect(hiddenDetail.body).toEqual(missing.body);
    expect(hiddenDownload.body).toEqual(missing.body);
    expect(hiddenDownload.headers["content-disposition"]).toBeUndefined();
    expect(await publicationState()).toEqual(before);

    const legacyDetail = await signed(request(app).get(`/api/reports/exports/${legacyId}`), "admin").expect(200);
    expect(legacyDetail.body.data).toMatchObject({ id: legacyId, userId: memberId, parameters: null, recordCount: null });
    const legacyCsv = await signed(request(app).get(`/api/reports/exports/${legacyId}?download=true`), "admin").expect(200);
    expect(parse<Record<string, string>>(legacyCsv.text, { columns: true, skip_empty_lines: true })).toMatchObject([
      { groupBy: "categoryGroup", label: "Synthetic export expenses", amount: "35.00", currency: "ZMW" },
    ]);
  }, 15_000);

  for (const reportType of reportTypes) {
    it.each(deniedRoles)(`denies %s ${reportType} creation in their own mine scope without publication effects`, async role => {
      const actorId = actors.get(role)!.id;
      const before = await exportState(actorId);
      const admission = await signed(request(app).get("/api/reports/exports"), role);
      const response = await create(reportType, role);
      const after = await exportState(actorId);
      // Preserve the response and persisted effects before any expected RED assertion.
      console.info(JSON.stringify({ reportExportAuthority: {
        ...observation("denied-create", reportType, role, response), metadataAdmission: admission.status,
        jobsBefore: before.jobs.length, jobsAfter: after.jobs.length,
        publicationAuditsBefore: before.publicationAudits.length, publicationAuditsAfter: after.publicationAudits.length,
      } }));
      expect.soft(admission.status).toBe(403);
      expect.soft(response.status).toBe(403);
      expect.soft(response.body.error?.code).toBe("FORBIDDEN");
      expect.soft(response.headers["content-type"]).not.toContain("text/csv");
      expect.soft(response.headers["content-disposition"]).toBeUndefined();
      expect.soft(after).toEqual(before);
    });

    it(`allows a member's populated mine ${reportType} create, metadata and download`, async () => {
      const id = await memberArtifact(reportType);
      const detail = await metadata(id);
      expect(detail.status).toBe(200);
      expect(detail.body.data).toMatchObject({ id, userId: actors.get("member")!.id, parameters: { scope: "mine" } });
      const response = await download(id);
      assertMemberCsv(response, reportType);
    });

    it.each(deniedRoles)(`denies an existing member ${reportType} download after current %s downgrade`, async role => {
      const id = await memberArtifact(reportType);
      const allowed = await download(id);
      assertMemberCsv(allowed, reportType);
      const userId = actors.get("member")!.id;
      await db.update(householdMembers).set({ role }).where(and(
        eq(householdMembers.householdId, a), eq(householdMembers.userId, userId),
      ));
      // The fixture changes the grant directly because the household role-change
      // controller's legacy enum does not accept Professional. Authenticate through
      // native login again so a revoked credential cannot masquerade as this denial.
      await loginActor("member");
      const [grant] = await db.select({ userId: householdMembers.userId,
        householdId: householdMembers.householdId, role: householdMembers.role }).from(householdMembers).where(and(
        eq(householdMembers.householdId, a), eq(householdMembers.userId, userId),
      ));
      const before = await exportState(userId);
      // Keep the same creator, household, private account and mine parameters.
      // The fresh native SID is authenticated; only the export grant changes.
      const identity = await signed(request(app).get("/api/auth/me"));
      const list = await signed(request(app).get("/api/reports/exports"));
      const detail = await metadata(id);
      const response = await download(id);
      const after = await exportState(userId);
      console.info(JSON.stringify({ reportExportAuthority: {
        ...observation("downgraded-download", reportType, role, response),
        currentGrant: grant,
        identityAdmission: identity.status, listAdmission: list.status, metadataAdmission: detail.status,
        jobsBefore: before.jobs.length, jobsAfter: after.jobs.length,
        publicationAuditsBefore: before.publicationAudits.length, publicationAuditsAfter: after.publicationAudits.length,
      } }));
      expect.soft(identity.status).toBe(200);
      expect.soft(identity.body.data?.user?.id).toBe(userId);
      expect.soft(grant).toEqual({ userId, householdId: a, role });
      expect.soft(list.status).toBe(403);
      expect.soft(detail.status).toBe(403);
      expect.soft(response.status).toBe(403);
      expect.soft(response.body.error?.code).toBe("FORBIDDEN");
      expect.soft(response.headers["content-type"]).not.toContain("text/csv");
      expect.soft(response.headers["content-disposition"]).toBeUndefined();
      expect.soft(response.text).not.toContain(headers[reportType]);
      expect.soft(after).toEqual(before);
    });

    it(`preserves a member's valid legacy ${reportType} download without stored parameters`, async () => {
      const id = await memberArtifact(reportType);
      await db.update(dataExports).set({ parameters: null }).where(and(
        eq(dataExports.id, id), eq(dataExports.householdId, a), eq(dataExports.userId, actors.get("member")!.id),
      ));
      const response = await download(id);
      assertMemberCsv(response, reportType, { groupBy: "categoryGroup", label: "Synthetic export expenses" });
      const detail = await metadata(id);
      expect(detail.status).toBe(200);
      expect(detail.body.data).toMatchObject({ id, userId: actors.get("member")!.id, parameters: null });
    });

    it.each(deniedRoles)(`denies an existing member legacy-null ${reportType} download after current %s downgrade`, async role => {
      const id = await memberArtifact(reportType), userId = actors.get("member")!.id;
      await db.update(dataExports).set({ parameters: null }).where(and(
        eq(dataExports.id, id), eq(dataExports.householdId, a), eq(dataExports.userId, userId),
      ));
      const legacyDetail = await metadata(id);
      expect(legacyDetail.status).toBe(200);
      expect(legacyDetail.body.data).toMatchObject({ id, userId, householdId: a, status: "completed", parameters: null });
      const allowed = await download(id);
      assertMemberCsv(allowed, reportType, { groupBy: "categoryGroup", label: "Synthetic export expenses" });

      await db.update(householdMembers).set({ role }).where(and(
        eq(householdMembers.householdId, a), eq(householdMembers.userId, userId),
      ));
      // Reauthenticate the actual creator after the controlled fixture downgrade.
      // Keep the same legacy artifact, household, owner and visible ZMW accounts.
      await loginActor("member");
      const [grant] = await db.select({ userId: householdMembers.userId,
        householdId: householdMembers.householdId, role: householdMembers.role }).from(householdMembers).where(and(
        eq(householdMembers.householdId, a), eq(householdMembers.userId, userId),
      ));
      const before = await exportState(userId);
      const identity = await signed(request(app).get("/api/auth/me"));
      const list = await signed(request(app).get("/api/reports/exports"));
      const detail = await metadata(id);
      const response = await download(id);
      const after = await exportState(userId);
      // Persist the reached response and publication effects before denial checks.
      console.info(JSON.stringify({ reportExportAuthority: {
        ...observation("downgraded-legacy-null-download", reportType, role, response),
        artifactId: id, artifactParameters: before.jobs.find(job => job.id === id)?.parameters,
        currentGrant: grant,
        identityAdmission: identity.status, listAdmission: list.status, metadataAdmission: detail.status,
        jobsBefore: before.jobs.length, jobsAfter: after.jobs.length,
        publicationAuditsBefore: before.publicationAudits.length, publicationAuditsAfter: after.publicationAudits.length,
      } }));
      expect.soft(identity.status).toBe(200);
      expect.soft(identity.body.data?.user?.id).toBe(userId);
      expect.soft(grant).toEqual({ userId, householdId: a, role });
      expect.soft(list.status).toBe(403);
      expect.soft(detail.status).toBe(403);
      expect.soft(response.status).toBe(403);
      expect.soft(response.body.error?.code).toBe("FORBIDDEN");
      expect.soft(response.headers["content-type"]).not.toContain("text/csv");
      expect.soft(response.headers["content-disposition"]).toBeUndefined();
      expect.soft(response.text).not.toContain(headers[reportType]);
      expect.soft(after).toEqual(before);
    });

    it.each(["CREATE", "PROCESS", "legacy-null PROCESS"] as const)(
      `withholds ${reportType} publication when its %s audit cannot commit`, async mode => {
        const userId = actors.get("member")!.id;
        const action = mode === "CREATE" ? "CREATE" : "PROCESS";
        const legacy = mode === "legacy-null PROCESS";
        const artifactId = action === "PROCESS" ? await memberArtifact(reportType) : undefined;
        if (artifactId) {
          if (legacy) await db.update(dataExports).set({ parameters: null }).where(and(
            eq(dataExports.id, artifactId), eq(dataExports.householdId, a), eq(dataExports.userId, userId),
          ));
          const allowed = await download(artifactId);
          assertMemberCsv(allowed, reportType, legacy
            ? { groupBy: "categoryGroup", label: "Synthetic export expenses" }
            : { groupBy: "category", label: "Synthetic export groceries" });
        }
        const before = await exportState(userId);
        const fault = await installAuditFault(reportType, action, artifactId, legacy);
        try {
          const response = action === "CREATE" ? await create(reportType) : await download(artifactId!);
          const after = await exportState(userId);
          const witness = await auditFaultWitness(fault);
          console.info(JSON.stringify({ reportExportAuthority: {
            ...observation(`audit-fault-${mode}`, reportType, "member", response),
            artifactId, fault, witness, jobsBefore: before.jobs.length,
            jobsAfter: after.jobs.map(job => ({ id: job.id, status: job.status, fileUrl: job.file_url, recordCount: job.record_count })),
            publicationAuditsBefore: before.publicationAudits.length, publicationAuditsAfter: after.publicationAudits.length,
          } }));
          expect.soft(witness).toEqual({ is_called: true, last_value: "1" });
          expect.soft(response.status).toBe(500);
          expect.soft(response.body).toHaveProperty("error");
          expect.soft(response.headers["content-type"]).not.toContain("text/csv");
          expect.soft(response.headers["content-disposition"]).toBeUndefined();
          expect.soft(response.text).not.toContain(headers[reportType]);
          expect.soft(response.text).not.toContain("Synthetic export groceries");
          expect.soft(response.text).not.toContain("Synthetic export expenses");
          if (action === "CREATE") {
            for (const job of after.jobs) {
              expect.soft(job.status).not.toBe("completed");
              expect.soft(job.file_url).toBeNull();
              expect.soft(job.record_count).toBeNull();
            }
            expect.soft({ ...after, jobs: before.jobs }).toEqual(before);
          } else expect.soft(after).toEqual(before);
        } finally {
          await dropAuditFault(fault);
        }
        const beforeRecovery = await exportState(userId);
        const recoveryId = action === "CREATE" ? await memberArtifact(reportType) : artifactId!;
        if (action === "PROCESS") {
          const recovered = await download(recoveryId);
          assertMemberCsv(recovered, reportType, legacy
            ? { groupBy: "categoryGroup", label: "Synthetic export expenses" }
            : { groupBy: "category", label: "Synthetic export groceries" });
        }
        const afterRecovery = await exportState(userId);
        const added = afterRecovery.publicationAudits.filter(audit => !beforeRecovery.publicationAudits.some(old => old.id === audit.id));
        expect(added).toEqual([expect.objectContaining({ user_id: userId, action,
          entity_type: "data_export", entity_id: recoveryId })]);
        if (action === "PROCESS") expect({ ...afterRecovery, publicationAudits: beforeRecovery.publicationAudits }).toEqual(beforeRecovery);
      },
    );
  }

  // Non-transaction reports build between two authority cuts. The second cut
  // must re-check the current grant before any publication effect.
  it.each(["create", "download"] as const)("refuses a budget %s when the grant is downgraded while the report is built", async step => {
    const userId = actors.get("member")!.id;
    const artifactId = step === "download" ? await memberArtifact("budget") : undefined;
    const before = await exportState(userId);
    const actual = Client.prototype.query;
    let downgraded = false;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function(this: Client, ...args: unknown[]) {
      const command = args[0];
      const text = typeof command === "string" ? command
        : command && typeof command === "object" && "text" in command ? String(command.text) : "";
      if (!downgraded && /^\s*select\b/i.test(text) && /from\s+"budgets"/i.test(text)) {
        downgraded = true;
        return (async () => {
          await pool.query("UPDATE household_members SET role='view_only' WHERE household_id=$1 AND user_id=$2", [a, userId]);
          return Reflect.apply(actual, this, args);
        })();
      }
      return Reflect.apply(actual, this, args);
    } as typeof Client.prototype.query);
    let response: request.Response;
    try {
      response = step === "create" ? await create("budget") : await download(artifactId!);
    } finally {
      spy.mockRestore();
    }
    const after = await exportState(userId);
    console.info(JSON.stringify({ reportExportAuthority: { ...observation(`mid-build-downgrade-${step}`, "budget", "member", response),
      downgraded, jobsAfter: after.jobs.map(job => ({ id: job.id, status: job.status })) } }));
    expect(downgraded).toBe(true);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe("FORBIDDEN");
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect(response.text).not.toContain(headers.budget);
    expect(after.publicationAudits).toEqual(before.publicationAudits);
    if (step === "download") {
      expect(after.jobs).toEqual(before.jobs);
    } else {
      const added = after.jobs.filter(job => !before.jobs.some(old => old.id === job.id));
      expect(added).toEqual([expect.objectContaining({ status: "failed", file_url: null, record_count: null })]);
    }
  });

  describe("CSV creation and download errors against current custody", () => {
    const date = "2026-10-19";
    const rate = { from: "XTS", to: "ZMW", date };
    const terms: ExportReportInput = {
      ...input("spending"), reportType: "transactions", scope: "household",
      startDate: date, endDate: date, accountId: ids.sharedAccount,
    };
    const submit = (requested: ExportReportInput = terms) => signed(request(app).post("/api/reports/exports"), "admin").send(requested);
    const fetchCsv = (artifactId: string) =>
      signed(request(app).get(`/api/reports/exports/${artifactId}?download=true`), "admin");

    async function submitWithFailedTransitionWitness(adminId: string, requested: ExportReportInput = terms) {
      const statesInPublication: Array<Pick<typeof dataExports.$inferSelect, "status" | "fileUrl" | "recordCount">[]> = [];
      const authorize = reportExportAuthority.withReportExportAuthority;
      const authority = vi.spyOn(reportExportAuthority, "withReportExportAuthority")
        .mockImplementation(async (actor, session, read, options) => authorize(actor, session, async (tx, role) => {
          const result = await read(tx, role);
          if (actor.householdId === a && actor.userId === adminId && options?.aggregatePhase === "publication") {
            // Read from the same transaction after the real callback, before its locks release.
            statesInPublication.push(await tx.select({
              status: dataExports.status, fileUrl: dataExports.fileUrl, recordCount: dataExports.recordCount,
            }).from(dataExports).where(and(
              eq(dataExports.householdId, a), eq(dataExports.userId, adminId),
              eq(dataExports.exportType, requested.reportType), eq(dataExports.dateRangeStart, requested.startDate),
              eq(dataExports.dateRangeEnd, requested.endDate),
            )));
          }
          return result;
        }, options));
      const outsideTransaction = vi.spyOn(db, "update");
      try {
        const response = await submit(requested).expect(422).expect("Content-Type", /application\/json/);
        expect.soft(statesInPublication).toEqual([[{ status: "failed", fileUrl: null, recordCount: null }]]);
        expect.soft(outsideTransaction.mock.calls.filter(([table]) => table === dataExports)).toHaveLength(0);
        return response;
      } finally {
        outsideTransaction.mockRestore();
        authority.mockRestore();
      }
    }

    async function assertMissingRate() {
      const { rows } = await db.execute<{ rate: string | null }>(sql`
        SELECT ${resolvedDatedFlowFxRate(a, sql`${rate.from}::text`, rate.to, sql`${date}::date`)} AS rate
      `);
      expect(rows).toEqual([{ rate: null }]);
    }

    it("commits a merchant spending FX refusal inside publication authority", async () => {
      const adminId = actors.get("admin")!.id;
      const merchant = await signed(request(app).post("/api/merchants"), "owner")
        .send({ name: "Synthetic aggregate FX merchant", category: "Shopping" }).expect(201);
      const merchantId = merchant.body.data.merchant.id as string;
      try {
        const purchase = await signed(request(app).post("/api/transactions"), "owner").send({
          accountId: ids.sharedAccount, merchantId, name: "Synthetic aggregate FX expense", date, type: "expense",
          amount: { amount: "42.57", currency: "ZMW" }, isPrivate: false, idempotencyKey: randomUUID(),
        }).expect(201);
        const transactionId = purchase.body.data.id as string;
        await assertMissingRate();
        const [legacy] = await db.update(transactions).set({ currency: rate.from })
          .where(and(eq(transactions.id, transactionId), eq(transactions.householdId, a)))
          .returning({ merchantId: transactions.merchantId, date: transactions.date, currency: transactions.currency });
        expect(legacy).toEqual({ merchantId, date, currency: rate.from });
        const before = await exportState(adminId);

        const response = await submitWithFailedTransitionWitness(adminId, {
          ...terms, reportType: "spending", groupBy: "merchant", merchantId,
        });

        expect(response.body).toMatchObject({ success: false, error: { code: "MISSING_FX_RATE", details: rate } });
        expect(response.body.data).toBeUndefined();
        expect(response.headers["content-disposition"]).toBeUndefined();
        const after = await exportState(adminId);
        const jobs = after.jobs.filter(job => !before.jobs.some(old => old.id === job.id));
        expect(jobs).toEqual([expect.objectContaining({
          export_type: "spending", status: "failed", file_url: null, record_count: null,
        })]);
        expect(after.publicationAudits).toEqual(before.publicationAudits);
      } finally {
        await db.delete(merchants).where(and(eq(merchants.id, merchantId), eq(merchants.householdId, a)));
      }
    }, 30_000);

    it.each([
      { action: "create", code: "MISSING_FX_RATE", currency: rate.from },
      { action: "download", code: "MISSING_FX_RATE", currency: rate.from },
      { action: "create", code: "FINANCIAL_DATA_UNAVAILABLE", currency: null },
      { action: "download", code: "FINANCIAL_DATA_UNAVAILABLE", currency: null },
    ])("checks current custody before $action returns $code", async ({ action, code, currency }) => {
      const adminId = actors.get("admin")!.id;
      const ownerId = actors.get("owner")!.id;
      const purchase = await signed(request(app).post("/api/transactions"), "owner").send({
        accountId: ids.sharedAccount, name: "Synthetic transaction export expense", date, type: "expense",
        amount: { amount: "42.57", currency: "ZMW" }, isPrivate: false, idempotencyKey: randomUUID(),
      }).expect(201);
      const transactionId = purchase.body.data.id as string;

      let artifactId: string | undefined;
      if (action === "download") {
        const created = await submit().expect(200);
        const id = created.body.data.id as string;
        expect(created.body.data).toMatchObject({ userId: adminId, status: "completed", recordCount: 1 });
        artifactId = id;
        observedExportIds.add(id);
        const existing = await fetchCsv(id).expect(200).expect("Content-Type", /text\/csv/);
        expect(parse(existing.text, { columns: true })).toMatchObject([{ transactionId, currency: "ZMW" }]);
      }
      const begin = () => artifactId ? fetchCsv(artifactId) : submit();

      // Model an old ledger row whose booked unit is unknown or has no quote.
      if (currency !== null) await assertMissingRate();
      // An unknown unit can only exist on a row with no posting receipt (chk_transaction_posting_receipt).
      const legacy = currency === null ? { postingMode: null, postedAccountIsAsset: null, postedBalanceDelta: null } : {};
      await db.update(transactions).set({ currency, ...legacy }).where(and(eq(transactions.id, transactionId), eq(transactions.householdId, a)));
      const before = await exportState(adminId);

      const unchanged = action === "create"
        ? await submitWithFailedTransitionWitness(adminId)
        : await begin().expect(422).expect("Content-Type", /application\/json/);
      expect(unchanged.body).toMatchObject({ success: false, error: { code } });
      if (code === "MISSING_FX_RATE") expect(unchanged.body.error.details).toEqual(rate);
      else expect(unchanged.body.error).not.toHaveProperty("details");
      expect(unchanged.headers["content-disposition"]).toBeUndefined();

      let sourceError: unknown;
      let release!: () => void;
      const pause = new Promise<void>(resolve => { release = resolve; });
      const generate = reportsExportService.generateExportFile.bind(reportsExportService);
      const spy = vi.spyOn(reportsExportService, "generateExportFile").mockImplementationOnce(async (...args) => {
        try {
          return await generate(...args);
        } catch (error) {
          sourceError = error;
          await pause;
          throw error;
        }
      });

      const publication = begin().then(response => response);
      const drained = Promise.allSettled([publication]);
      let writer: Promise<request.Response> | undefined;
      let changed: request.Response;
      try {
        await expect.poll(() => sourceError, { timeout: 6000 }).toBeDefined();
        if (code === "MISSING_FX_RATE") {
          expect(sourceError).toBeInstanceOf(CalculationError);
          expect(sourceError).toMatchObject({ code, context: rate });
        } else {
          expect(sourceError).toBeInstanceOf(TransactionReportDenominationUnavailable);
        }
        let writerFinished = false;
        writer = signed(request(app).put(`/api/accounts/${ids.sharedAccount}`), "owner")
          .send({ isPrivate: true }).expect(200).then(response => response);
        void writer.then(() => { writerFinished = true; }, () => { writerFinished = true; });
        await expect.poll(() => writerFinished, { timeout: 6000 }).toBe(true);
        expect((await writer).body.data).toMatchObject({ id: ids.sharedAccount, ownerUserId: ownerId, isPrivate: true });
        release();
        changed = await publication;
      } finally {
        release();
        await drained;
        if (writer) await Promise.allSettled([writer]);
        spy.mockRestore();
      }

      expect(changed.status).toBe(409);
      const { timestamp: _timestamp, ...error } = changed.body.error;
      expect({ ...changed.body, error }).toEqual({
        success: false, error: { code: "CONFLICT", message: "Report sources changed. Retry the export." },
      });
      expect(changed.headers["content-type"]).toContain("application/json");
      expect(changed.headers["content-disposition"]).toBeUndefined();
      expect(changed.text).not.toContain(rate.from);
      expect(changed.text).not.toContain(rate.date);
      expect(changed.text).not.toContain(transactionId);
      await signed(request(app).get(`/api/accounts/${ids.sharedAccount}`), "admin").expect(404);

      const after = await exportState(adminId);
      expect(after.publicationAudits).toEqual(before.publicationAudits);
      if (action === "download") {
        expect(after.jobs).toEqual(before.jobs);
      } else {
        const newJobs = after.jobs.filter(job => !before.jobs.some(old => old.id === job.id));
        expect(newJobs).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
          export_type: "transactions", status: "failed", file_url: null, record_count: null,
        })));
      }
    }, 30_000);
  });

  describe("publication against the current aggregate audience", () => {
    const category = "Synthetic export groceries";
    const expense = "137.61";
    const aggregateType = { spending: "amount", cashflow: "expenses", budget: "actual", networth: "netWorth" } as const;
    const amounts = {
      spending: { shared: "157.61", private: "20.00" },
      cashflow: { shared: "157.61", private: "20.00" },
      budget: { shared: "157.61", private: "20.00" },
      networth: { shared: "1031.28", private: "180.00" },
    } satisfies Record<ReportType, { shared: string; private: string }>;
    const attempts = ["create", "download"] as const;
    const cases = [
      ...reportTypes.flatMap(reportType => attempts.map(action => ({ reportType, action, fromPrivate: false }))),
      { reportType: "cashflow", action: "download", fromPrivate: true } as const,
    ];
    let expenseId: string;

    const adminId = () => actors.get("admin")!.id;
    const ownerId = () => actors.get("owner")!.id;
    const reportInput = (reportType: ReportType): ExportReportInput => ({ ...input(reportType), scope: "household" });
    const submit = (terms: ExportReportInput) => signed(request(app).post("/api/reports/exports"), "admin").send(terms);
    const fetchCsv = (artifactId: string) =>
      signed(request(app).get(`/api/reports/exports/${artifactId}?download=true`), "admin");

    async function createArtifact(terms: ExportReportInput, recordCount = 1) {
      const response = await submit(terms).expect(200);
      const { id } = response.body.data;
      expect(response.body.data).toMatchObject({
        userId: adminId(), householdId: a, exportType: terms.reportType, status: "completed", recordCount,
        fileUrl: `/api/reports/exports/${id}?download=true`,
      });
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      observedExportIds.add(id);
      return id as string;
    }

    async function postExpense(accountId: string, role: "owner" | "admin", amount: string, expenseCategoryId = categoryId, date = "2026-10-15") {
      const response = await signed(request(app).post("/api/transactions"), role).send({
        accountId, categoryId: expenseCategoryId, name: "Synthetic aggregate expense", date,
        type: "expense", amount: { amount, currency: "ZMW" }, isPrivate: false, idempotencyKey: randomUUID(),
      }).expect(201);
      expect(response.body.data).toMatchObject({ accountId, amount: { amount, currency: "ZMW" }, isPrivate: false });
      return response.body.data.id as string;
    }

    async function setOwnerAccountPrivacy(isPrivate: boolean) {
      const saved = await signed(request(app).put(`/api/accounts/${ids.sharedAccount}`), "owner").send({ isPrivate }).expect(200);
      expect(saved.body.data).toMatchObject({ id: ids.sharedAccount, ownerUserId: ownerId(), isPrivate });
      const [current] = await db.select({ ownerUserId: accounts.ownerUserId, isPrivate: accounts.isPrivate })
        .from(accounts).where(and(eq(accounts.id, ids.sharedAccount), eq(accounts.householdId, a)));
      expect(current).toEqual({ ownerUserId: ownerId(), isPrivate });
      await signed(request(app).get(`/api/accounts/${ids.sharedAccount}`), "admin").expect(isPrivate ? 404 : 200);
    }

    function assertAmount(content: string, reportType: ReportType, amount: string) {
      const [heading, ...data] = content.trim().split(/\r?\n/);
      expect(heading).toBe(headers[reportType]);
      expect(data).toHaveLength(1);
      // All fixture labels are comma-free. Compare the exact amount column.
      const cells = data[0].split(",");
      const row = Object.fromEntries(heading.split(",").map((key, index) => [key, cells[index]]));
      expect(row[aggregateType[reportType]]).toBe(amount);
      expect(row.currency).toBe("ZMW");
      if (reportType === "cashflow") expect(row.dataType).toBe("actual");
      if (reportType === "spending") expect(row.label).toBe(category);
      if (reportType === "budget") expect(row.category).toBe(category);
    }

    async function afterAggregate(terms: ExportReportInput, startRequest: () => request.Test, change: () => Promise<void>) {
      let captured: Awaited<ReturnType<typeof reportsExportService.generateExportFile>> | undefined;
      let release!: () => void;
      const latch = new Promise<void>(resolve => { release = resolve; });
      const actual = reportsExportService.generateExportFile.bind(reportsExportService);
      const spy = vi.spyOn(reportsExportService, "generateExportFile").mockImplementation(async (...args) => {
        const result = await actual(...args);
        const [householdId, userId, scope, requested] = args;
        if (!captured && householdId === a && userId === adminId() && scope === "household"
          && requested.reportType === terms.reportType && requested.startDate === terms.startDate && requested.endDate === terms.endDate) {
          captured = result;
          await latch;
        }
        return result;
      });
      const publication = startRequest().then(result => result);
      const drained = Promise.allSettled([publication]);
      let writer: Promise<void> | undefined;
      try {
        await expect.poll(() => captured, { timeout: 6000 }).toBeDefined();
        // The real generation has finished. Wait for the ordinary write to
        // commit before publication resumes. The timeout observes, never aborts.
        let writeFinished = false;
        writer = change();
        void writer.then(() => { writeFinished = true; }, () => { writeFinished = true; });
        await expect.poll(() => writeFinished, { timeout: 6000 }).toBe(true);
        await writer;
        release();
        return { candidate: captured!, response: await publication };
      } finally {
        release();
        await drained;
        if (writer) await Promise.allSettled([writer]);
        spy.mockRestore();
      }
    }

    function assertConflict(response: request.Response, reportType: ReportType, amount: string) {
      expect.soft(response.status).toBe(409);
      const { error: responseError, ...body } = response.body ?? {};
      const { timestamp: _timestamp, ...error } = responseError ?? {};
      expect.soft({ ...body, error }).toEqual({
        success: false, error: { code: "CONFLICT", message: expect.stringMatching(/retry|try again/i) },
      });
      expect.soft(response.headers["content-type"]).toContain("application/json");
      expect.soft(response.headers["content-disposition"]).toBeUndefined();
      expect.soft(response.text).not.toContain(headers[reportType]);
      expect.soft(error.message ?? "").not.toContain(amount);
      expect.soft(response.text).not.toContain(ids.sharedAccount);
      expect.soft(response.text).not.toContain(category);
    }

    async function visibilityRevisions() {
      const { rows } = await pool.query<{ id: string; revision: string }>(`SELECT id,
        public.read_report_export_visibility_revision(id, false)::text AS revision
        FROM public.households WHERE id = ANY($1::uuid[])`, [[a, b]]);
      expect(rows).toHaveLength(2);
      return Object.fromEntries(rows.map(({ id, revision }) => [id, revision]));
    }

    beforeEach(async () => {
      // Keep a populated, always-visible control after the other account changes.
      const own = await signed(request(app).post("/api/accounts"), "admin").send({
        name: "Synthetic stable aggregate cash", type: "checking", currency: "ZMW", initialBalance: "200.00",
      }).expect(201);
      await postExpense(own.body.data.id, "admin", "20.00");
      expenseId = await postExpense(ids.sharedAccount, "owner", expense);
    });

    afterEach(async () => { await db.delete(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, a)); });

    it.each(cases)("$reportType $action discards the candidate after an account audience change (starts private: $fromPrivate)", async ({
      reportType, action, fromPrivate,
    }) => {
      if (fromPrivate) await setOwnerAccountPrivacy(true);
      const terms = reportInput(reportType);
      const artifactId = action === "download" ? await createArtifact(terms) : undefined;
      const before = await exportState(adminId());
      const { candidate, response } = await afterAggregate(terms, () => artifactId ? fetchCsv(artifactId) : submit(terms), async () => {
        if (!artifactId) {
          const { jobs } = await exportState(adminId());
          expect(jobs).toEqual([expect.objectContaining({
            export_type: reportType, status: "pending", file_url: null, record_count: null,
          })]);
        }
        await setOwnerAccountPrivacy(!fromPrivate);
      });
      const beforeAmount = amounts[reportType][fromPrivate ? "private" : "shared"];
      const freshAmount = amounts[reportType][fromPrivate ? "shared" : "private"];
      assertAmount(candidate.content, reportType, beforeAmount);
      assertConflict(response, reportType, beforeAmount);

      const after = await exportState(adminId());
      expect.soft(after.publicationAudits).toEqual(before.publicationAudits);
      if (artifactId) {
        expect.soft(after.jobs).toEqual(before.jobs);
      } else {
        expect.soft(after.jobs).toEqual([expect.objectContaining({
          export_type: reportType, status: "failed", file_url: null, record_count: null,
        })]);
      }
      const [grant] = await db.select({ role: householdMembers.role }).from(householdMembers).where(and(
        eq(householdMembers.householdId, a), eq(householdMembers.userId, adminId()),
      ));
      expect(grant).toEqual({ role: "admin" });

      const freshId = artifactId ?? await createArtifact(terms);
      const fresh = await fetchCsv(freshId);
      assertMemberCsv(fresh, reportType);
      assertAmount(fresh.text, reportType, freshAmount);
      const restored = await exportState(adminId());
      const addedAudits = restored.publicationAudits.filter(row => !after.publicationAudits.some(old => old.id === row.id));
      expect(addedAudits.map(row => row.action).sort()).toEqual(artifactId ? ["PROCESS"] : ["CREATE", "PROCESS"]);
      for (const audit of addedAudits) {
        expect(audit).toMatchObject({ entity_id: freshId, user_id: adminId(), details: { recordCount: 1 } });
      }
    }, 30_000);

    it.each(attempts)("discards forecast CSV on %s when a signed rule pauses after rendering", async action => {
      const terms = { ...reportInput("cashflow"), includeForecast: true, forecastMonths: 1 };
      const name = `Synthetic forecast pause ${randomUUID()}`;
      const activeExpense = "291.43";
      const pausedExpense = "100.00";
      const recordCount = 2;
      const assertForecast = (content: string, projectedExpenses: string) => {
        const rows = parse(content, { columns: true, skip_empty_lines: true });
        expect(rows).toMatchObject([
          { periodStart: first, dataType: "actual", expenses: "157.61", currency: "ZMW" },
          { periodStart: "2026-11-01", dataType: "forecast", expenses: projectedExpenses, currency: "ZMW" },
        ]);
      };
      try {
        const created = await signed(request(app).post("/api/recurring"), "owner").send({
          accountId: ids.sharedAccount, name, type: "expense", frequency: "monthly",
          amount: { amount: activeExpense, currency: "ZMW" }, nextDueDate: "2026-11-05", autoLinkEnabled: false,
        }).expect(201);
        const ruleId = created.body.data.id as string;
        expect(ruleId).toMatch(/^[0-9a-f-]{36}$/);
        const rulePath = `/api/recurring/${ruleId}`;
        const rule = { id: ruleId, accountId: ids.sharedAccount, householdId: a, isActive: true,
          amount: { amount: activeExpense, currency: "ZMW" }, nextDueDate: "2026-11-05" };
        const readRule = async (isPaused: boolean) => {
          const response = await signed(request(app).get(rulePath), "admin").expect(200);
          expect(response.body.data).toMatchObject({ ...rule, isPaused });
        };
        expect(created.body.data).toMatchObject({ ...rule, isPaused: false });
        await readRule(false);
        const artifactId = await createArtifact(terms, recordCount);
        const before = await exportState(adminId());
        expect(before.jobs).toMatchObject([{ id: artifactId, status: "completed", record_count: recordCount }]);
        const beforePause = await visibilityRevisions();
        const afterPause = { ...beforePause, [a]: String(BigInt(beforePause[a]) + 1n) };
        const { candidate, response } = await afterAggregate(terms,
          () => action === "create" ? submit(terms) : fetchCsv(artifactId), async () => {
            const atBarrier = await exportState(adminId());
            expect(atBarrier.publicationAudits).toEqual(before.publicationAudits);
            expect(atBarrier.jobs.filter(job => job.id !== artifactId)).toMatchObject(action === "create" ? [{
              status: "pending", file_url: null, record_count: null,
            }] : []);
            const paused = await signed(request(app).post(`${rulePath}/pause`), "owner").send({}).expect(200);
            expect(paused.body.data).toMatchObject({ id: ruleId, isActive: true, isPaused: true });
            await readRule(true);
            expect(await visibilityRevisions()).toEqual(afterPause);
          });
        expect(candidate.recordCount).toBe(recordCount);
        assertForecast(candidate.content, activeExpense);
        assertConflict(response, "cashflow", activeExpense);
        expect.soft(response.text).not.toContain(activeExpense);

        const after = await exportState(adminId());
        expect.soft(after.publicationAudits).toEqual(before.publicationAudits);
        expect.soft(after.jobs.filter(job => job.id === artifactId)).toEqual(before.jobs);
        expect.soft(after.jobs.filter(job => job.id !== artifactId)).toMatchObject(action === "create" ? [{
          status: "failed", export_type: "cashflow", file_url: null, record_count: null,
        }] : []);

        let freshId = artifactId;
        if (action === "create") {
          // Creation publishes metadata only. Also inspect the real CSV rendered by that retry.
          const generation = vi.spyOn(reportsExportService, "generateExportFile");
          try {
            freshId = await createArtifact(terms, recordCount);
            expect(generation).toHaveBeenCalledTimes(1);
            const regenerated = await generation.mock.results[0].value;
            expect(regenerated.recordCount).toBe(recordCount);
            assertForecast(regenerated.content, pausedExpense);
          } finally {
            generation.mockRestore();
          }
        }
        const fresh = await fetchCsv(freshId);
        assertMemberCsv(fresh, "cashflow");
        // With no active expense rule, the unchanged synthetic category budget supplies November's forecast.
        assertForecast(fresh.text, pausedExpense);
        const restored = await exportState(adminId());
        if (action === "create") {
          expect(restored.jobs.filter(job => job.id !== freshId)).toEqual(after.jobs);
          expect(restored.jobs.filter(job => job.id === freshId)).toMatchObject([{
            id: freshId, status: "completed", export_type: "cashflow", record_count: recordCount,
            file_url: `/api/reports/exports/${freshId}?download=true`, parameters: terms,
          }]);
        } else {
          expect(restored.jobs).toEqual(after.jobs);
        }
        const previousAuditIds = new Set(after.publicationAudits.map(row => row.id));
        const addedAudits = restored.publicationAudits.filter(row => !previousAuditIds.has(row.id));
        expect(restored.publicationAudits.filter(row => previousAuditIds.has(row.id))).toEqual(after.publicationAudits);
        const auditSource = { entity_id: freshId, user_id: adminId(), household_id: a };
        const process = { ...auditSource, action: "PROCESS", details: { exportType: "cashflow", recordCount } };
        expect(addedAudits.sort((left, right) => left.action.localeCompare(right.action))).toMatchObject(action === "create"
          ? [{ ...auditSource, action: "CREATE", details: { reportType: "cashflow", recordCount } }, process]
          : [process]);
        expect(await visibilityRevisions()).toEqual(afterPause);
      } finally {
        await db.delete(recurringTransactions).where(and(eq(recurringTransactions.householdId, a), eq(recurringTransactions.name, name)));
      }
    }, 30_000);

    it("discards a rendered budget CSV when signed confirmation creates the first monthly limit", async () => {
      const unplannedId = randomUUID();
      const unplannedName = "Synthetic first monthly limit";
      const confirmedLimit = "43.21";
      const actual = "17.89";
      const months: BudgetRecalculationApplyInput["months"] = 3;
      const recordCount = 2;
      const [household] = await db.select({ timeZone: households.timeZone }).from(households).where(eq(households.id, a));
      const terms = reportInput("budget");
      const budgetRows = (content: string) => parse(content, { columns: true, skip_empty_lines: true }) as Record<string, string>[];
      try {
        await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
        await db.insert(categories).values({ id: unplannedId, householdId: a, groupId,
          name: unplannedName, includeInBudget: true, displayOrder: 2 });
        // July and September total ZMW 129.63 across three closed months, including a zero August.
        await postExpense(ids.sharedAccount, "owner", "86.42", unplannedId, "2026-07-01");
        await postExpense(ids.sharedAccount, "owner", confirmedLimit, unplannedId, "2026-09-30");
        await postExpense(ids.sharedAccount, "owner", actual, unplannedId);

        // Lusaka is already in October while the UTC date is still in September.
        const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-09-30T22:00:00Z"));
        try {
          const preview = await signed(request(app).get("/api/budgets/recalculate/preview"), "owner").query({ months }).expect(200);
          const shown: BudgetRecalculationPreview = preview.body.data;
          expect(shown).toMatchObject({ mode: "preview", targetPeriod: "2026-10", periods: ["2026-07", "2026-08", "2026-09"] });
          const suggestion = shown.suggestions.find(row => row.categoryId === unplannedId);
          if (!suggestion) throw new Error("Expected a suggestion for the activity-bearing category");
          const amount = { amount: confirmedLimit, currency: "ZMW" };
          expect(suggestion).toEqual({ categoryId: unplannedId, categoryGroupId: null,
            historicalTotal: { amount: "129.63", currency: "ZMW" }, amount, currentBudget: null });
          const operationId = randomUUID();
          const confirmation: BudgetRecalculationApplyInput = { operationId, months, targetPeriod: shown.targetPeriod, suggestions: [suggestion] };
          // The preview crosses into October on the first. The later CSV reads the posted October 15 activity.
          clock.mockReturnValue(new Date("2026-10-15T12:00:00Z"));
          const artifactId = await createArtifact(terms, recordCount);
          const before = await exportState(adminId());
          expect(before.budgets.filter(row => row.categoryId === unplannedId)).toEqual([]);
          const previousRevisions = await visibilityRevisions();
          const appliedRevisions = { ...previousRevisions, [a]: String(BigInt(previousRevisions[a]) + 1n) };

          const { candidate, response } = await afterAggregate(terms, () => fetchCsv(artifactId), async () => {
            const applied = await signed(request(app).post("/api/budgets/recalculate/apply"), "owner").send(confirmation).expect(200);
            expect(applied.body).toEqual({ success: true, data: { operationId, targetPeriod: "2026-10", appliedCount: 1 } });
            expect(await visibilityRevisions()).toEqual(appliedRevisions);
          });
          expect(candidate.recordCount).toBe(recordCount);
          const staleRows = budgetRows(candidate.content);
          expect(staleRows).toHaveLength(recordCount);
          expect(staleRows.find(row => row.category === unplannedName)).toMatchObject({
            budgeted: "0.00", actual, status: "unbudgeted", currency: "ZMW",
          });
          expect(staleRows.find(row => row.category === category)).toMatchObject({
            budgeted: "100.00", actual: amounts.budget.shared, currency: "ZMW",
          });
          assertConflict(response, "budget", actual);
          expect.soft(response.text).not.toContain(unplannedName);

          const after = await exportState(adminId());
          expect(after.jobs).toEqual(before.jobs);
          expect(after.publicationAudits).toEqual(before.publicationAudits);
          expect(after.accounts).toEqual(before.accounts);
          expect(after.transactions).toEqual(before.transactions);
          expect(after.budgets.filter(row => row.categoryId !== unplannedId)).toEqual(before.budgets);
          const created = after.budgets.filter(row => row.categoryId === unplannedId);
          expect(created).toMatchObject([{ amount: null, period: "monthly", currency: "ZMW" }]);
          const [budget] = created;
          const periods = await db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, budget.id));
          expect(periods).toMatchObject([{ startDate: first, endDate: last, budgetAmount: confirmedLimit, currency: "ZMW" }]);
          const [receipt] = await db.select().from(auditLogs).where(eq(auditLogs.id, operationId));
          expect(receipt).toMatchObject({ householdId: a, userId: ownerId(), action: "UPDATE", entityType: "budget",
            details: { targetPeriod: "2026-10", appliedCount: 1, changes: [{ budgetId: budget.id, periodId: periods[0].id, amount }] } });

          const fresh = await fetchCsv(artifactId);
          assertMemberCsv(fresh, "budget");
          const freshRows = budgetRows(fresh.text);
          expect(freshRows).toHaveLength(recordCount);
          expect(freshRows.find(row => row.category === unplannedName)).toMatchObject({
            budgeted: confirmedLimit, actual, status: "under", currency: "ZMW",
          });
          expect(freshRows.find(row => row.category === category)).toEqual(staleRows.find(row => row.category === category));
          const restored = await exportState(adminId());
          expect(restored.jobs).toEqual(before.jobs);
          const auditIds = new Set(after.publicationAudits.map(row => row.id));
          expect(restored.publicationAudits.filter(row => auditIds.has(row.id))).toEqual(after.publicationAudits);
          expect(restored.publicationAudits.filter(row => !auditIds.has(row.id))).toMatchObject([{
            action: "PROCESS", entity_id: artifactId, user_id: adminId(), household_id: a,
            details: { exportType: "budget", recordCount },
          }]);
          expect(await visibilityRevisions()).toEqual(appliedRevisions);
        } finally {
          clock.mockRestore();
        }
      } finally {
        await db.update(households).set({ timeZone: household.timeZone }).where(eq(households.id, a));
        await db.delete(transactions).where(and(eq(transactions.householdId, a), eq(transactions.categoryId, unplannedId)));
        await db.delete(categories).where(and(eq(categories.householdId, a), eq(categories.id, unplannedId)));
      }
    }, 30_000);

    it("discards a spending candidate after two committed changes restore the original visibility", async () => {
      const terms = reportInput("spending");
      const artifactId = await createArtifact(terms);
      const before = await exportState(adminId());
      const { candidate, response } = await afterAggregate(terms, () => fetchCsv(artifactId), async () => {
        await setOwnerAccountPrivacy(true);
        await setOwnerAccountPrivacy(false);
      });
      assertAmount(candidate.content, "spending", amounts.spending.shared);
      assertConflict(response, "spending", amounts.spending.shared);
      const after = await exportState(adminId());
      expect.soft(after.jobs).toEqual(before.jobs);
      expect.soft(after.publicationAudits).toEqual(before.publicationAudits);

      const fresh = await fetchCsv(artifactId);
      assertMemberCsv(fresh, "spending");
      expect(fresh.text).toBe(candidate.content);
      const restored = await exportState(adminId());
      expect(restored.publicationAudits.filter(row => !after.publicationAudits.some(old => old.id === row.id)))
        .toEqual([expect.objectContaining({
          action: "PROCESS", entity_id: artifactId, details: expect.objectContaining({ recordCount: 1 }),
        })]);
    }, 30_000);

    it.each(attempts)("checks the current audience before returning an aggregate source error on %s", async action => {
      const terms = reportInput("budget");
      const artifactId = action === "download" ? await createArtifact(terms) : undefined;
      const before = await exportState(adminId());
      const rate = { from: "USD", to: "ZMW", date: "2026-10-15" };
      let audienceChanged = false;
      const runWithSourceError = async (changeAudience: boolean) => {
        const spy = vi.spyOn(reportsExportService, "generateExportFile").mockImplementationOnce(async () => {
          if (changeAudience) {
            await setOwnerAccountPrivacy(true);
            audienceChanged = true;
          }
          throw new CalculationError("MISSING_FX_RATE", rate);
        });
        try {
          return await (artifactId ? fetchCsv(artifactId) : submit(terms)).timeout({ deadline: 10_000 });
        } finally {
          spy.mockRestore();
        }
      };

      const unchanged = await runWithSourceError(false);
      expect(unchanged.status).toBe(422);
      expect(unchanged.body).toMatchObject({ success: false, error: { code: "MISSING_FX_RATE", details: rate } });
      expect(unchanged.headers["content-disposition"]).toBeUndefined();

      const changed = await runWithSourceError(true);
      expect(audienceChanged).toBe(true);
      assertConflict(changed, "budget", expense);
      expect(changed.body.error).not.toHaveProperty("details");
      expect(changed.text).not.toContain(rate.from);
      expect(changed.text).not.toContain(rate.date);
      const after = await exportState(adminId());
      expect(after.publicationAudits).toEqual(before.publicationAudits);
      if (artifactId) {
        expect(after.jobs).toEqual(before.jobs);
      } else {
        expect(after.jobs).toMatchObject(Array.from({ length: 2 }, () => ({
          status: "failed", file_url: null, record_count: null,
        })));
      }
    }, 30_000);

    it("publishes a stable spending cut across an amount-only update", async () => {
      const terms = reportInput("spending");
      const artifactId = await createArtifact(terms);
      const stable = await fetchCsv(artifactId);
      assertMemberCsv(stable, "spending");
      assertAmount(stable.text, "spending", "157.61");
      const before = await exportState(adminId());
      const { candidate, response } = await afterAggregate(terms, () => fetchCsv(artifactId), async () => {
        const changed = await signed(request(app).put(`/api/transactions/${expenseId}`), "owner").send({
          amount: { amount: "615.73", currency: "ZMW" },
        }).expect(200);
        expect(changed.body.data).toMatchObject({ id: expenseId, accountId: ids.sharedAccount, isPrivate: false,
          amount: { amount: "615.73", currency: "ZMW" } });
        const [stored] = await db.select({ amount: transactions.amount }).from(transactions).where(eq(transactions.id, expenseId));
        expect(stored?.amount).toBe("615.73");
      });
      assertAmount(candidate.content, "spending", "157.61");
      assertMemberCsv(response, "spending");
      expect(response.text).toBe(candidate.content);
      expect(response.text).toBe(stable.text);
      const after = await exportState(adminId());
      expect(after.jobs).toEqual(before.jobs);
      expect(after.publicationAudits.filter(row => !before.publicationAudits.some(old => old.id === row.id)))
        .toEqual([expect.objectContaining({ action: "PROCESS", entity_id: artifactId })]);
      const fresh = await fetchCsv(artifactId);
      assertMemberCsv(fresh, "spending");
      assertAmount(fresh.text, "spending", "635.73");
    }, 30_000);

    it("audits the regenerated spending row count without changing the stored creation count", async () => {
      const artifactId = await createArtifact(reportInput("spending"));
      const before = await exportState(adminId());
      expect(before.jobs).toMatchObject([{ id: artifactId, status: "completed", record_count: 1 }]);
      expect(before.publicationAudits).toMatchObject([{
        action: "CREATE", entity_id: artifactId, details: { recordCount: 1 },
      }]);

      const addedCategoryId = randomUUID();
      const addedCategory = "Synthetic export books";
      await db.insert(categories).values({
        id: addedCategoryId, householdId: a, groupId, name: addedCategory, includeInBudget: true, displayOrder: 1,
      });
      await postExpense(ids.sharedAccount, "owner", "33.29", addedCategoryId);

      const response = await fetchCsv(artifactId);
      assertMemberCsv(response, "spending");
      const [, ...rows] = response.text.trim().split(/\r?\n/);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        expect.stringContaining(`category,${category},157.61,ZMW,`),
        expect.stringContaining(`category,${addedCategory},33.29,ZMW,`),
      ]));

      const after = await exportState(adminId());
      expect(after.jobs).toEqual(before.jobs);
      expect(after.publicationAudits.filter(audit => audit.action === "CREATE")).toEqual(before.publicationAudits);
      expect(after.publicationAudits.filter(audit => audit.action === "PROCESS")).toMatchObject([{
        entity_id: artifactId, household_id: a, user_id: adminId(),
        details: { exportType: "spending", recordCount: rows.length },
      }]);
    }, 30_000);

    it("rechecks the stored net-worth audience when an owner adds a private account after generation", async () => {
      // Make existing synthetic accounts globally visible for the stored-total
      // branch, then let the real worker write a fully evidenced capture.
      await db.update(accounts).set({ isPrivate: false }).where(and(eq(accounts.householdId, a),
        inArray(accounts.id, [ids.privateAccount, ...accountIds.values()])));
      const inventory = () => db.select({ id: accounts.id, isPrivate: accounts.isPrivate }).from(accounts)
        .where(eq(accounts.householdId, a)).orderBy(accounts.id);
      const allShared = await inventory();
      expect(allShared.length).toBeGreaterThan(1);
      expect(allShared.every(row => row.isPrivate === false)).toBe(true);
      expect(await snapshotWorker.processHousehold(a)).toBe(true);
      const captures = () => db.select().from(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, a));
      const captured = await captures();
      expect(captured).toHaveLength(1);
      const [snapshot] = captured;
      const proof = decodeCapturedWorth(snapshot);
      expect(proof?.facts.contributions.map(row => row.accountId).sort()).toEqual(allShared.map(row => row.id).sort());
      const terms = { ...reportInput("networth"), startDate: snapshot.date, endDate: snapshot.date };
      const artifactId = await createArtifact(terms);
      const before = await exportState(adminId());
      const { candidate, response } = await afterAggregate(terms, () => fetchCsv(artifactId), async () => {
        const inserted = await signed(request(app).post("/api/accounts"), "owner").send({
          name: "Synthetic later private cash", type: "checking", currency: "ZMW", initialBalance: "511.49", isPrivate: true,
        }).expect(201);
        const id = inserted.body.data.id as string;
        expect(inserted.body.data).toMatchObject({ ownerUserId: ownerId(), isPrivate: true });
        expect(await inventory()).toEqual([...allShared, { id, isPrivate: true }].sort((left, right) => left.id.localeCompare(right.id)));
        await signed(request(app).get(`/api/accounts/${id}`), "admin").expect(404);
      });
      assertAmount(candidate.content, "networth", snapshot.netWorth);
      expect(candidate.content).toContain(`${snapshot.date},${snapshot.netWorth},${snapshot.totalAssets},${snapshot.totalLiabilities},ZMW`);
      assertConflict(response, "networth", snapshot.netWorth);
      const after = await exportState(adminId());
      expect.soft(after.jobs).toEqual(before.jobs);
      expect.soft(after.publicationAudits).toEqual(before.publicationAudits);
      expect(await captures()).toEqual(captured);

      // A newer hidden account did not contribute to that historical capture.
      // A new request may safely produce the same figures through projection.
      const fresh = await fetchCsv(artifactId);
      assertMemberCsv(fresh, "networth");
      expect(fresh.text).toBe(candidate.content);
      const restored = await exportState(adminId());
      expect(restored.publicationAudits.filter(row => !after.publicationAudits.some(old => old.id === row.id)))
        .toEqual([expect.objectContaining({ action: "PROCESS", entity_id: artifactId })]);
    }, 30_000);
  });

});
