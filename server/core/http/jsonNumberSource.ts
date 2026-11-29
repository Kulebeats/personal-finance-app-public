/**
 * The text of a top-level JSON number exactly as the client wrote it.
 *
 * JSON.parse turns 9007199254740993 into 9007199254740992 and
 * 0.0099999999999999999 into 0.01, so a money field sent as a JSON number
 * cannot be checked from the parsed value. The global JSON parser keeps the
 * request bytes, after any Content-Encoding is inflated, as `req.rawBody`
 * (app.ts); this re-reads them with the reviver's source text (ES2025
 * JSON.parse source access, Node 21+; `__tests__/jsonNumberSource.test.ts`
 * proves it on the runtime CI uses).
 *
 * @module core/http/jsonNumberSource
 */

interface ReviverContext {
  source?: string;
}

interface NumberToken {
  source: string;
  value: number;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The top-level `field` number token of a UTF-8 JSON body; throws on a body that is not one. */
function readToken(rawBody: Buffer, field: string): NumberToken | undefined {
  const tokens = new WeakMap<object, NumberToken>();
  const root: unknown = JSON.parse(
    UTF8.decode(rawBody),
    function (this: unknown, key: string, value: unknown, context?: ReviverContext) {
      if (key === field && typeof value === "number" && typeof this === "object" && this !== null
        && typeof context?.source === "string") {
        tokens.set(this, { source: context.source, value });
      }
      return value;
    },
  );
  return typeof root === "object" && root !== null ? tokens.get(root) : undefined;
}

/**
 * The source text of `field` on the top-level object of `rawBody`, provided it
 * is the token that parsed to `parsedValue` (the value already on req.body).
 * Undefined when there is no raw body, the field is not a number in it, the
 * re-read disagrees with req.body, or the bytes are not UTF-8 JSON (a body
 * sent in another `utf-*` charset that express.json accepts). Callers treat
 * undefined as "cannot be read exactly" and refuse with a 400, so a body this
 * cannot re-read never becomes a 500 or a guessed amount.
 */
export function topLevelJsonNumberSource(rawBody: unknown, field: string, parsedValue: number): string | undefined {
  if (!Buffer.isBuffer(rawBody)) return undefined;
  let token: NumberToken | undefined;
  try {
    token = readToken(rawBody, field);
  } catch {
    // Not UTF-8 JSON: the deliberate refusal above, not a swallowed fault.
    return undefined;
  }
  return token !== undefined && Object.is(token.value, parsedValue) ? token.source : undefined;
}
