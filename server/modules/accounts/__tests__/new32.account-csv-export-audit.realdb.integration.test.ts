import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { accountBalanceSnapshots, accounts, auditLogs, householdMembers, transactions, users } from "@shared/schema";
import * as csvFormatter from "../../../core/csv";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { businessAuditService } from "../../../services/BusinessAuditService";
import { calendarClock } from "../../../services/householdCalendarToday";

function download(actor: SignedHousehold, accountId: string) {
  return request(actor.app).get(`/api/accounts/${accountId}/transactions/export`).set(actor.headers);
}

function exportAuditFilter(actor: SignedHousehold, accountId: string) {
  return and(eq(auditLogs.userId, actor.userId), eq(auditLogs.entityId, accountId),
    eq(auditLogs.entityType, "data_export"), eq(auditLogs.action, "PROCESS"));
}

function readExportAudits(actor: SignedHousehold, accountId: string) {
  return db.select({ householdId: auditLogs.householdId, details: auditLogs.details })
    .from(auditLogs).where(exportAuditFilter(actor, accountId));
}

describe("NEW-32 signed account transaction CSV PROCESS audit", () => {
  it("keeps a formatter refusal unaudited and audits a complete retry once", async () => {
    const actor = await createSignedHousehold("new32-csv-format", "ZMW");
    try {
      const accountId = await insertAccount(actor);
      const target = { householdId: actor.householdId, ownerUserId: actor.userId, accountId, currency: "ZMW" };
      const [legacy] = await db.insert(transactions).values({
        ...target, type: "expense", date: "2026-02-01", name: "Synthetic legacy expense", amount: "-7.25",
      }).returning({ id: transactions.id });
      await db.insert(transactions).values({
        ...target, type: "income", date: "2026-02-02", name: "Synthetic newer income", amount: "12.34",
      });

      const refused = await download(actor, accountId).expect(400);
      expect(refused.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
      expect(refused.headers["content-type"]).toMatch(/^application\/json\b/);
      expect(refused.headers["content-disposition"]).toBeUndefined();
      expect(await readExportAudits(actor, accountId)).toEqual([]);
      const [stored] = await db.select({ amount: transactions.amount })
        .from(transactions).where(eq(transactions.id, legacy.id));
      expect(stored?.amount).toBe("-7.25");

      await db.update(transactions).set({ amount: "7.25" }).where(eq(transactions.id, legacy.id));
      const exported = await download(actor, accountId).expect(200);
      expect(exported.headers["content-type"]).toMatch(/^text\/csv\b/);
      expect(exported.headers["content-disposition"]).toBe('attachment; filename="transactions.csv"');
      const rows = parse(exported.text, { columns: true }) as Array<{ Date: string; Merchant: string; Amount: string }>;
      expect(rows.map(({ Date, Merchant, Amount }) => [Date, Merchant, Amount])).toEqual([
        ["2026-02-02", "Synthetic newer income", "12.34"], ["2026-02-01", "Synthetic legacy expense", "-7.25"],
      ]);
      expect(await readExportAudits(actor, accountId)).toEqual([
        { householdId: null, details: { exportType: "account_transactions", fileFormat: "csv", recordCount: 2 } },
      ]);
    } finally {
      await actor.cleanup();
    }
  }, 30_000);

  it("rolls back an inserted audit and withholds the attachment when audit completion rejects", async () => {
    const actor = await createSignedHousehold("new32-csv-audit-failure", "ZMW");
    try {
      const accountId = await insertAccount(actor);
      await db.insert(transactions).values({
        householdId: actor.householdId, ownerUserId: actor.userId, accountId, currency: "ZMW",
        type: "expense", date: "2026-02-01", name: "Synthetic purchase", amount: "10.50",
      });

      let insertedAuditId: string | undefined;
      const log = businessAuditService.log.bind(businessAuditService);
      const audit = vi.spyOn(businessAuditService, "log").mockImplementation(async entry => {
        await log(entry);
        if (!entry.tx || entry.userId !== actor.userId || entry.entityId !== accountId ||
            entry.entityType !== "data_export" || entry.action !== "PROCESS") return;
        const [inserted] = await entry.tx.select({ id: auditLogs.id })
          .from(auditLogs).where(exportAuditFilter(actor, accountId));
        insertedAuditId = inserted?.id;
        throw new Error("Synthetic account CSV audit failure after insert");
      });
      try {
        const refused = await download(actor, accountId).expect(500);
        expect(refused.body).toMatchObject({ success: false, error: { code: "INTERNAL_ERROR" } });
        expect(refused.headers["content-type"]).toMatch(/^application\/json\b/);
        expect(refused.headers["content-disposition"]).toBeUndefined();
        expect(insertedAuditId).toEqual(expect.any(String));
        expect(await readExportAudits(actor, accountId)).toEqual([]);
      } finally {
        audit.mockRestore();
      }

      const exported = await download(actor, accountId).expect(200);
      expect(exported.headers["content-disposition"]).toBe('attachment; filename="transactions.csv"');
      expect(parse(exported.text, { columns: true })).toEqual([
        expect.objectContaining({ Date: "2026-02-01", Merchant: "Synthetic purchase", Amount: "-10.50" }),
      ]);
      expect(await readExportAudits(actor, accountId)).toEqual([
        { householdId: null, details: { exportType: "account_transactions", fileFormat: "csv", recordCount: 1 } },
      ]);
    } finally {
      await actor.cleanup();
    }
  }, 30_000);
});

type PublicationWitness = {
  path: string;
  entityId: string;
  exportType: "account_summary" | "account_balance_history";
  filename: string;
  header: string[];
  rows: string[][];
  armOnFixtureRow?: (cells: unknown[]) => boolean;
  failOnFinalRow: (cells: unknown[]) => boolean;
  expectedFooter?: string[];
};

function publicationProcessFilter(entityId: string) {
  // The fresh entity belongs only to this fixture. Catch misattribution as well.
  return and(eq(auditLogs.entityId, entityId), eq(auditLogs.entityType, "data_export"), eq(auditLogs.action, "PROCESS"));
}

function publicationProcessAudits(entityId: string) {
  return db.select({ id: auditLogs.id, userId: auditLogs.userId, householdId: auditLogs.householdId, details: auditLogs.details })
    .from(auditLogs).where(publicationProcessFilter(entityId));
}

async function storedFinancialRows(householdId: string) {
  const accountRows = await db.select().from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id);
  const snapshots = await db.select({ row: accountBalanceSnapshots }).from(accountBalanceSnapshots)
    .innerJoin(accounts, eq(accounts.id, accountBalanceSnapshots.accountId)).where(eq(accounts.householdId, householdId))
    .orderBy(accountBalanceSnapshots.accountId, accountBalanceSnapshots.date);
  return { accounts: accountRows, snapshots: snapshots.map(({ row }) => row) };
}

async function verifyPublicationFormatFailure(actor: SignedHousehold, witness: PublicationWitness) {
  const signedDownload = () => request(actor.app).get(witness.path).set(actor.headers);
  const financialRows = await storedFinancialRows(actor.householdId);
  expect(await publicationProcessAudits(witness.entityId)).toEqual([]);

  const realFormat = csvFormatter.sanitizeCsvRow;
  const arm = witness.armOnFixtureRow;
  let earlierRowFormatted = false;
  let reached = false;
  const formatter = vi.spyOn(csvFormatter, "sanitizeCsvRow").mockImplementation(cells => {
    const formatted = realFormat(cells);
    if (arm?.(cells)) earlierRowFormatted = true;
    if ((!arm || earlierRowFormatted) && witness.failOnFinalRow(cells)) {
      reached = true;
      throw new Error("Synthetic account publication CSV formatter failure");
    }
    return formatted;
  });
  try {
    const refused = await signedDownload();
    if (arm) expect(earlierRowFormatted, "the formatter completed the earlier fixture row").toBe(true);
    expect(reached, "the real formatter completed the final row before the injected failure").toBe(true);
    expect(refused.status).toBe(500);
    expect(refused.body).toMatchObject({ success: false, error: { code: "INTERNAL_ERROR" } });
    expect(refused.body).not.toHaveProperty("data");
    expect(refused.headers["content-type"]).toMatch(/^application\/json\b/);
    expect(refused.headers["content-disposition"]).toBeUndefined();
  } finally {
    formatter.mockRestore();
  }

  const failureAudits = await publicationProcessAudits(witness.entityId);
  // Continue through the clean retry even if the current publication recorded a premature audit.
  expect.soft(failureAudits, "a formatter refusal must leave no PROCESS audit on the fixture entity").toEqual([]);
  expect(await storedFinancialRows(actor.householdId)).toEqual(financialRows);

  const exported = await signedDownload().expect(200);
  expect(exported.headers["content-type"]).toMatch(/^text\/csv\b/);
  expect(exported.headers["content-disposition"]).toBe('attachment; filename="' + witness.filename + '"');
  // Summary adds narrower footer rows. Decode with a real parser and compare the entire account table.
  const decoded = parse(exported.text, { skip_empty_lines: true, relax_column_count: true }) as string[][];
  expect(decoded.filter(row => row.length === witness.header.length)).toEqual([witness.header, ...witness.rows]);
  if (witness.expectedFooter) expect(decoded.at(-1)).toEqual(witness.expectedFooter);
  const afterRetry = await publicationProcessAudits(witness.entityId);
  const failedIds = new Set(failureAudits.map(audit => audit.id));
  expect(afterRetry.filter(audit => !failedIds.has(audit.id))).toEqual([
    expect.objectContaining({
      userId: actor.userId,
      householdId: null,
      details: { exportType: witness.exportType, fileFormat: "csv", recordCount: witness.rows.length },
    }),
  ]);
  expect(await storedFinancialRows(actor.householdId)).toEqual(financialRows);
}

it("writes an overdrawn balance as a number, not text, and totals under Balance with their currency", async () => {
  const actor = await createSignedHousehold("new35-negative-csv", "ZMW");
  try {
    const accountId = await insertAccount(actor, { name: "Synthetic overdrawn", initialBalance: "-58.12", balance: "-58.12" });
    const file = async (path: string) =>
      (await request(actor.app).get(`/api/accounts/${path}`).set(actor.headers).expect(200)).text.split("\n");

    const summary = await file("summary/export");
    expect(summary[1]).toBe("Synthetic overdrawn,checking,,-58.12,ZMW,true");
    expect(summary.find(line => line.startsWith("Net Worth,"))).toBe("Net Worth,,,-58.12,ZMW");
    const history = await file(`${accountId}/balance-history/export`);
    expect(history.length).toBeGreaterThan(1);
    expect(history.at(-1)).toMatch(/^\d{4}-\d{2}-\d{2},-58\.12$/);
  } finally {
    await actor.cleanup();
  }
}, 30_000);

describe("NEW-32 signed summary and history CSV PROCESS waits for formatting", () => {
  it("audits only the complete summary retry with the requester-visible account count", async () => {
    const actor = await createSignedHousehold("new32-summary-format", "ZMW");
    const peerId = randomUUID();
    try {
      // A fellow household member whose private account the requester cannot export.
      await db.insert(users).values({
        id: peerId, username: "new32-export-peer-" + peerId, email: peerId + "@example.invalid",
        passwordHash: "", emailVerified: true,
      });
      await db.insert(householdMembers).values({ householdId: actor.householdId, userId: peerId, role: "member" });
      const sharedName = 'Synthetic shared, "' + actor.householdId + '"';
      const privateName = "Synthetic requester private " + actor.userId;
      const coverageFooter = ["Coverage", "Legacy instruments without proven account access are not included"];
      await insertAccount(actor, { name: sharedName, isPrivate: false, ownerUserId: null,
        initialBalance: "125.25", balance: "125.25", displayOrder: 0 });
      await insertAccount(actor, { name: privateName, isPrivate: true,
        initialBalance: "55.50", balance: "55.50", displayOrder: 1 });
      await insertAccount(actor, { name: "Synthetic peer private " + peerId, isPrivate: true, ownerUserId: peerId,
        initialBalance: "988.89", balance: "988.89", displayOrder: 2 });

      await verifyPublicationFormatFailure(actor, {
        path: "/api/accounts/summary/export",
        entityId: actor.householdId,
        exportType: "account_summary",
        filename: "accounts-summary.csv",
        header: ["Account Name", "Type", "Institution", "Balance", "Currency", "Is Asset"],
        rows: [
          [sharedName, "checking", "", "125.25", "ZMW", "true"],
          [privateName, "checking", "", "55.50", "ZMW", "true"],
        ],
        armOnFixtureRow: cells => cells.length === 6 && cells[0] === privateName && csvFormatter.sanitizeCsvField(cells[3]) === "55.50",
        failOnFinalRow: cells => cells.length === 2 && cells[0] === coverageFooter[0] && cells[1] === coverageFooter[1],
        expectedFooter: coverageFooter,
      });
    } finally {
      try {
        await actor.cleanup(async () => { await db.delete(auditLogs).where(publicationProcessFilter(actor.householdId)); });
      } finally {
        await db.delete(users).where(eq(users.id, peerId));
      }
    }
  }, 30_000);

  it.each(["dated snapshots", "current-only fallback"] as const)(
    "audits only the complete balance-history retry for %s", async source => {
      const actor = await createSignedHousehold("new32-history-format", "ZMW");
      let accountId: string | undefined;
      try {
        // A valid finite amount derived from the fresh fixture. Match both date and amount.
        const targetBalance = (Number.parseInt(actor.householdId.slice(0, 8), 16) + 10_001) / 100;
        const isDated = source === "dated snapshots";
        const currentBalance = isDated ? "99.99" : targetBalance.toFixed(2);
        const id = await insertAccount(actor, { isPrivate: false, ownerUserId: null,
          initialBalance: currentBalance, balance: currentBalance });
        accountId = id;
        const earlierDate = "2026-04-05";
        const earlierBalance = 73.19;
        const targetDate = isDated ? "2026-04-06" : "2026-04-08";
        if (isDated) {
          await db.insert(accountBalanceSnapshots).values([
            { accountId: id, date: targetDate, balance: targetBalance.toFixed(2) },
            { accountId: id, date: earlierDate, balance: earlierBalance.toFixed(2) },
          ]);
        }
        // Pin the existing household clock so the real fallback date is deterministic.
        const calendar = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-04-08T12:00:00Z"));
        try {
          const rows = [[targetDate, String(targetBalance)]];
          if (isDated) rows.unshift([earlierDate, String(earlierBalance)]);
          await verifyPublicationFormatFailure(actor, {
            path: "/api/accounts/" + id + "/balance-history/export",
            entityId: id,
            exportType: "account_balance_history",
            filename: "balance-history.csv",
            header: ["Date", "Amount"],
            rows,
            armOnFixtureRow: isDated
              ? cells => cells.length === 2 && cells[0] === earlierDate && csvFormatter.sanitizeCsvField(cells[1]) === String(earlierBalance)
              : undefined,
            failOnFinalRow: cells => cells.length === 2 && cells[0] === targetDate && csvFormatter.sanitizeCsvField(cells[1]) === String(targetBalance),
          });
        } finally {
          calendar.mockRestore();
        }
      } finally {
        await actor.cleanup(async () => {
          if (accountId) await db.delete(auditLogs).where(publicationProcessFilter(accountId));
        });
      }
    }, 30_000,
  );
});
