/**
 * Text of a response body for "no hidden number" checks, with ids and
 * timestamps removed.
 *
 * A random UUID or a timestamp can contain the digits of a hidden amount
 * ("…-7350-…"), which made a plain substring check flake. Only a whole value
 * at an id field (`id`, `…Id`, `…_id`, `…Key`, `…By`, or an array under one) that is exactly
 * a UUID, or at a time field (`…At`, `…_at`, `date`, `timestamp`) that is
 * exactly an ISO timestamp, is masked (Codex B5). Every other value is kept
 * verbatim, so a hidden amount is still caught wherever it appears, glued to
 * an id or a timestamp included.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?$/;
const ID_FIELD = /^id$|Id$|_id$|Ids$|_ids$|Key$|By$/; // uploadedBy and idempotencyKey hold ids too
const TIME_FIELD = /At$|_at$|^date$|^timestamp$/;

function masked(value: unknown, field: string | null): unknown {
  if (Array.isArray(value)) return value.map((item) => masked(item, field));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, masked(item, key)]));
  }
  if (typeof value !== "string" || field === null) return value;
  if (ID_FIELD.test(field) && UUID.test(value)) return "<id>";
  if (TIME_FIELD.test(field) && ISO_TIMESTAMP.test(value)) return "<time>";
  return value;
}

/**
 * A short unique tag for a fixture's name, in letters only: a name is not an id
 * field, so digits in it would read as a hidden amount ("goal e1d42004").
 */
export function letterTag(id: string): string {
  return id.slice(0, 8).replace(/\d/g, (digit) => "ghijklmnop".charAt(Number(digit)));
}

export function textWithoutIds(body: unknown): string {
  // Round-trip first so Dates and Money serialise as they do on the wire.
  return JSON.stringify(masked(JSON.parse(JSON.stringify(body) ?? "null"), null));
}
