import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { pool } from "../db";
import { batchImportKey, withImportAdmission } from "../services/import/admission";

const SETTINGS = "select current_setting('jit') as jit, current_setting('TimeZone') as zone";

describe("every application session runs in UTC with JIT off", () => {
  it("the application pool", async () => {
    expect((await pool.query(SETTINGS)).rows).toEqual([{ jit: "off", zone: "UTC" }]);
  });

  it("the import writer's own pool", async () => {
    const rows = await withImportAdmission(async (admission) => {
      await admission.acquire(batchImportKey(randomUUID(), randomUUID()));
      return admission.transaction(async (tx) => (await tx.execute(sql.raw(SETTINGS))).rows);
    });
    expect(rows).toEqual([{ jit: "off", zone: "UTC" }]);
  });
});
