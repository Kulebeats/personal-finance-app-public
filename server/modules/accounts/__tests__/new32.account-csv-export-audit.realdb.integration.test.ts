import { parse } from "csv-parse/sync";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { auditLogs, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { businessAuditService } from "../../../services/BusinessAuditService";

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
