import { DrizzleQueryError, sql } from "drizzle-orm";
import express from "express";
import pg from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { db, pool } from "../../db";
import { apiErrorMiddleware, asyncHandler } from "../errorHandler";

const UUID = "12345678-1234-4abc-8def-123456789abc";
const INVALID_UUID = "new33-bound-value-sentinel";
const ROUTE = "/new33-driver-probe/:ignored";
const URL = "/new33-driver-probe/new33-raw-path-sentinel?ignored=new33-raw-query-sentinel";
const REQUEST_ID = "new33-request-id";
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type UuidReader = (value: string) => Promise<{ rows: Array<{ id: string }> }>;

const readers = [
  {
    name: "direct pool",
    read: (value: string) => pool.query<{ id: string }>("SELECT $1::uuid AS id /* new33-sql-sentinel */", [value]),
    errorType: pg.DatabaseError,
  },
  {
    name: "Drizzle",
    read: async (value: string) => db.execute<{ id: string }>(sql`SELECT ${value}::uuid AS id /* new33-sql-sentinel */`),
    errorType: DrizzleQueryError,
  },
];

function mountedProbe(read: UuidReader, value: string) {
  let driverFailure: unknown;
  const app = express();
  // The SQL argument is closed over before Supertest sends anything. The path
  // and query are independent sentinels for the production log boundary.
  app.get(ROUTE, asyncHandler(async (req, res) => {
    req.requestId = REQUEST_ID;
    try {
      const { rows: [row] } = await read(value);
      if (!row) throw new Error("The UUID probe returned no row");
      res.json({ id: row.id });
    } catch (error) {
      driverFailure = error;
      throw error;
    }
  }));
  app.use(apiErrorMiddleware);
  return { app, failure: () => driverFailure };
}

it.each(readers)("NEW-33 maps a real $name UUID parse rejection to a safe 400 and WARN", async ({ read, errorType }) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const valid = mountedProbe(read, UUID);
    const success = await request(valid.app).get(URL);
    expect(success.status).toBe(200);
    expect(success.body).toEqual({ id: UUID });
    expect(valid.failure()).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    const invalid = mountedProbe(read, INVALID_UUID);
    const response = await request(invalid.app).get(URL);
    const failure = invalid.failure();
    expect(failure).toBeInstanceOf(errorType);
    const terminal = failure instanceof DrizzleQueryError ? failure.cause : failure;
    expect(terminal).toBeInstanceOf(pg.DatabaseError);
    expect(terminal).toMatchObject({ code: "22P02" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, error: {
      code: "VALIDATION_ERROR", message: "Invalid input", timestamp: expect.stringMatching(ISO_UTC), fields: [],
    } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(errorLog).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();

    const [line] = warn.mock.calls[0];
    expect(warn.mock.calls[0]).toHaveLength(1);
    for (const output of [response.text, String(line)]) {
      expect(output).not.toMatch(/new33-(?:bound-value|raw-path|raw-query|sql)-sentinel|failed query|select\s+\$1|invalid input syntax/i);
      expect(output).not.toContain(UUID);
    }
    const { error, ...event } = JSON.parse(String(line)) as { error: { name: string; code: string; stack?: string[] } };
    expect(event).toEqual({ timestamp: expect.stringMatching(ISO_UTC), level: "warn",
      message: "Database rejected request input", requestId: REQUEST_ID, route: ROUTE, method: "GET" });
    const { stack, ...identity } = error;
    expect(identity).toEqual({ name: expect.stringMatching(/^(Error|DatabaseError)$/), code: "22P02" });
    if (stack !== undefined) {
      expect(stack.length).toBeLessThanOrEqual(5);
      expect(stack).toEqual(stack.map(() => expect.stringMatching(/^at /)));
    }
  } finally {
    info.mockRestore();
    errorLog.mockRestore();
    warn.mockRestore();
  }
});
