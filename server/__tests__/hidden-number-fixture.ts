/**
 * Text of a response body for "no hidden number" checks, with ids and
 * timestamps removed.
 *
 * A random UUID or a timestamp can contain the digits of a hidden amount
 * ("…-7350-…"), which made a plain substring check flake. Every other value
 * is kept, so a hidden amount is still caught wherever it appears: an amount,
 * a balance, a percent, a message or a metadata field.
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;

export function textWithoutIds(body: unknown): string {
  return JSON.stringify(body).replace(UUID, "<id>").replace(ISO_TIMESTAMP, "<time>");
}
