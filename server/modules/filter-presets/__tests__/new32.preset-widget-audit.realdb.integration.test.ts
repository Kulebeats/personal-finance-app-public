/**
 * NEW-32: a saved filter or report layout change commits with its audit row or
 * not at all, and a preset's audit row never holds the filters themselves.
 */
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogs, filterPresets, userDisplaySettings } from "@shared/schema";
import { createSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { businessAuditService } from "../../../services/BusinessAuditService";

type Verb = "post" | "patch" | "delete";
let actor: SignedHousehold;

const call = (verb: Verb, path: string, body: object = {}) => request(actor.app)[verb](path).set(actor.headers).send(body);
const preset = (name: string) => ({
  name, context: "transactions", filters: { search: "synthetic-private-search", type: "expense" },
});
const stored = async () => ({
  presets: await db.select().from(filterPresets).where(eq(filterPresets.householdId, actor.householdId)).orderBy(filterPresets.id),
  display: await db.select().from(userDisplaySettings).where(eq(userDisplaySettings.userId, actor.userId)),
  audits: await db.select().from(auditLogs).where(eq(auditLogs.userId, actor.userId)).orderBy(auditLogs.id),
});

/** The next audit row is written, then its write fails. */
function failNextAudit() {
  const log = businessAuditService.log.bind(businessAuditService);
  vi.spyOn(businessAuditService, "log").mockImplementationOnce(async (entry) => {
    await log(entry);
    throw new Error("Synthetic audit failure");
  });
}

beforeAll(async () => { actor = await createSignedHousehold("new32-preset-audit", "ZMW"); }, 30_000);
afterEach(() => vi.restoreAllMocks());
afterAll(() => actor.cleanup(async () => {
  await db.delete(filterPresets).where(eq(filterPresets.householdId, actor.householdId));
  await db.delete(userDisplaySettings).where(eq(userDisplaySettings.userId, actor.userId));
}));

describe("saved filter and report layout audit", () => {
  it("rolls back each write whose audit row fails", async () => {
    const id: string = (await call("post", "/api/filter-presets", preset("Synthetic kept filter")).expect(201)).body.data.id;
    await call("patch", "/api/settings/report-widgets", { hasCompletedWidgetSetup: true }).expect(200);
    const before = await stored();

    const writes: ReadonlyArray<readonly [Verb, string, object]> = [
      ["post", "/api/filter-presets", preset("Synthetic lost filter")],
      ["post", "/api/filter-presets", { ...preset("Synthetic lost default"), isDefault: true }],
      ["patch", `/api/filter-presets/${id}`, { name: "Synthetic lost rename", isDefault: true }],
      ["delete", `/api/filter-presets/${id}`, {}],
      ["patch", "/api/settings/report-widgets", { hasCompletedWidgetSetup: false }],
      ["post", "/api/settings/report-widgets/reset", {}],
    ];
    for (const [verb, path, body] of writes) {
      failNextAudit();
      expect((await call(verb, path, body)).status, `${verb} ${path}`).toBe(500);
      vi.restoreAllMocks();
      expect(await stored(), `${verb} ${path}`).toEqual(before);
    }
  }, 30_000);

  it("records create, change and delete with the filter count, not the filters", async () => {
    const id: string = (await call("post", "/api/filter-presets", preset("Synthetic audited filter")).expect(201)).body.data.id;
    await call("patch", `/api/filter-presets/${id}`, { name: "Synthetic renamed filter", filters: { search: "synthetic-private-search" } }).expect(200);
    await call("delete", `/api/filter-presets/${id}`).expect(204);

    const rows = await db.select().from(auditLogs)
      .where(and(eq(auditLogs.entityType, "filter_preset"), eq(auditLogs.entityId, id)));
    const details = (action: string) => rows.find((row) => row.action === action)?.details;
    const first = { name: "Synthetic audited filter", context: "transactions", isDefault: false, isShared: false, filterKeyCount: 2 };
    const renamed = { ...first, name: "Synthetic renamed filter", filterKeyCount: 1 };

    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.userId === actor.userId && row.householdId === actor.householdId)).toBe(true);
    expect(details("CREATE")).toMatchObject({ newValue: first });
    expect(details("UPDATE")).toMatchObject({ oldValue: first, newValue: renamed });
    expect(details("DELETE")).toMatchObject({ oldValue: renamed });
    expect(JSON.stringify(rows)).not.toContain("synthetic-private-search");
  });
});
