import type { Request, Response } from "express";
import { afterEach, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../../core/errors";
import { apiErrorMiddleware } from "../../../utils/errorHandler";
import { ReportExportVisibilityConflict } from "../../reports/reportExportVisibility";
import { classifyRecapBuildFailure } from "../recap-failure";
import { captureRecapPeriod } from "../recap-period-capture.writer";

const { transaction } = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("../../../db", () => ({ db: { transaction }, pool: {} }));

const householdId = "00000000-0000-4000-8000-000000000101";
const userId = "00000000-0000-4000-8000-000000000102";

const capture = () => captureRecapPeriod(householdId, userId, {
  from: "2026-11-16", to: "2026-11-22",
}, { kind: "explicit" });

function captureHttpError(error: Error) {
  const request = {
    method: "POST",
    baseUrl: "/api/weekly-recap",
    route: { path: "/generate" },
  } as Request;
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  apiErrorMiddleware(error, request, response as unknown as Response, vi.fn());
  return response;
}

afterEach(() => {
  transaction.mockReset();
  vi.restoreAllMocks();
});

it("logs structured capture diagnostics and surfaces a generic 500 for a nested database fault", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const email = "recap-fixture@example.invalid";
  const amount = "918273.54";
  const cause = Object.assign(new Error(`invalid syntax for ${email}`), {
    name: "DatabaseError",
    code: "22P02",
    detail: `Private Fixture Name, ${userId}, ${amount}, ${email}`,
  });
  transaction.mockRejectedValueOnce(new Error(
    `Failed query: INSERT INTO private_fixture_table VALUES ($1, $2, $3, $4)\nparams: ${householdId},${userId},${amount},${email}`,
    { cause },
  ));

  const error = await capture().catch((failure: unknown) => failure);
  if (!(error instanceof Error)) throw new Error("Expected the capture transaction to reject");

  expect(transaction).toHaveBeenCalledTimes(1);
  expect(output).toHaveBeenCalledTimes(1);
  const entry = JSON.parse(String(output.mock.calls[0][0])) as Record<string, unknown>;
  expect(entry).toMatchObject({ level: "error", message: "Could not store weekly recap capture", attempt: 1 });
  expect(entry.error).toEqual({ name: "DatabaseError", code: "22P02" });
  expect(error.message).toBe("Could not store weekly recap capture");
  expect(error).not.toHaveProperty("cause");

  const response = captureHttpError(error);
  expect(response.status).toHaveBeenCalledWith(500);
  expect(response.json).toHaveBeenCalledWith({
    success: false,
    error: { code: "INTERNAL_ERROR", message: "An internal error occurred. Please try again." },
  });
  expect(classifyRecapBuildFailure(error)).toBe("failed");

  const published = JSON.stringify({ logs: output.mock.calls, response: response.json.mock.calls });
  for (const value of ["Failed query", "private_fixture_table", "params:", "Private Fixture Name", householdId, userId, amount, email]) {
    expect(published).not.toContain(value);
  }
});

it("retries serialization and deadlock conflicts without logging an unexpected failure", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  transaction.mockRejectedValueOnce({ code: "40001" })
    .mockRejectedValueOnce({ code: "40P01" })
    .mockResolvedValueOnce(undefined);

  await expect(capture()).resolves.toBeUndefined();
  expect(transaction).toHaveBeenCalledTimes(3);
  expect(output).not.toHaveBeenCalled();
});

it("stops after three visibility conflicts and preserves the 409 contract", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  transaction.mockRejectedValue(new ReportExportVisibilityConflict());

  const error = await capture().catch((failure: unknown) => failure);
  if (!(error instanceof Error)) throw new Error("Expected the capture transaction to reject");

  expect(transaction).toHaveBeenCalledTimes(3);
  expect(captureHttpError(error).status).toHaveBeenCalledWith(409);
  expect(output).not.toHaveBeenCalled();
});

it("passes a forbidden capture through immediately", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const forbidden = new ForbiddenError("Weekly recap is unavailable");
  transaction.mockRejectedValueOnce(forbidden);

  await expect(capture()).rejects.toBe(forbidden);
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(output).not.toHaveBeenCalled();
});
