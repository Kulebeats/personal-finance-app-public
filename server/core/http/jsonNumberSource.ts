/**
 * The text of a top-level JSON number exactly as the client wrote it.
 *
 * JSON.parse turns 9007199254740993 into 9007199254740992 and
 * 0.0099999999999999999 into 0.01, so a money field sent as a JSON number
 * cannot be checked from the parsed value. The global JSON parser keeps the
 * request bytes as `req.rawBody` (app.ts); this re-reads them with the
 * reviver's source text (ES2025 JSON.parse source access, Node 21+).
 *
 * @module core/http/jsonNumberSource
 */

interface ReviverContext {
  source?: string;
}

/**
 * The source text of `field` on the top-level object of `rawBody`, or
 * undefined when there is no raw JSON body or `field` is not a number in it.
 * Callers treat undefined as "cannot be read exactly" and refuse.
 */
export function topLevelJsonNumberSource(rawBody: unknown, field: string): string | undefined {
  if (!Buffer.isBuffer(rawBody)) return undefined;
  const sources = new WeakMap<object, string>();
  const root: unknown = JSON.parse(
    rawBody.toString("utf8"),
    function (this: unknown, key: string, value: unknown, context?: ReviverContext) {
      if (key === field && typeof value === "number" && typeof this === "object" && this !== null
        && typeof context?.source === "string") {
        sources.set(this, context.source);
      }
      return value;
    },
  );
  return typeof root === "object" && root !== null ? sources.get(root) : undefined;
}
