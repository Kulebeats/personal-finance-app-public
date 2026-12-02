/**
 * Reports Module Validation Helpers
 *
 * Date-range, limit and cursor helpers, moved unchanged out of
 * reports.validation.ts (Rule 2). reports.validation.ts re-exports them, so
 * importers are unchanged.
 *
 * @module modules/reports/reports.validation-helpers
 */

import { ValidationError } from "../../core/errors";

// ============================================================================
// Validation Helpers
// ============================================================================

export function validateDateRange(from?: string, to?: string) {
  if (!from || !to) {
    throw new ValidationError("Date range is required", [
      { field: "from", message: "Required" },
      { field: "to", message: "Required" },
    ]);
  }
  const start = new Date(from);
  const end = new Date(to);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    throw new ValidationError("Invalid date format. Use YYYY-MM-DD", [
      { field: "format", message: "YYYY-MM-DD" },
    ]);
  }
  if (start > end) {
    throw new ValidationError("Start date cannot be after end date", [
      { field: "range", message: "Invalid range" },
    ]);
  }
  const maxRangeMs = 1000 * 60 * 60 * 24 * 365 * 2;
  if (end.getTime() - start.getTime() > maxRangeMs) {
    throw new ValidationError("Date range cannot exceed 2 years", [
      { field: "range", message: "Max 2 years" },
    ]);
  }
}

export function validateLimit(limit?: number): number {
  if (!limit || limit < 1) return 50;
  if (limit > 1000) return 1000;
  return limit;
}

export function validateMaxNodes(maxNodes?: number): number {
  if (!maxNodes || maxNodes < 1) return 20;
  if (maxNodes > 50) return 50;
  return maxNodes;
}

export function encodeCursor(
  date: Date | string,
  id: string,
  amount?: number | string
): string {
  const dateStr = date instanceof Date ? date.toISOString() : date;
  const parts = [dateStr, id];
  if (amount !== undefined) {
    parts.push(String(amount));
  }
  return Buffer.from(parts.join("|")).toString("base64");
}

export function parseCursor(
  cursor?: string | null
): { date: string; id: string; amount?: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64").toString("utf-8");
    const [date, id, amount] = decoded.split("|");
    if (!date || !id) return null;
    return { date, id, amount };
  } catch {
    return null;
  }
}
