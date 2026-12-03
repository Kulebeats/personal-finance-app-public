/**
 * AH-03: reads an authentication link (and, for AH-11, an MFA code) out of a
 * message the SMTP sink captured.
 *
 * The message is walked as MIME: each leaf part is decoded by its own
 * Content-Transfer-Encoding (7bit/8bit as sent, quoted-printable or base64),
 * and HTML entities are undone. Only decoded text is searched, so an encoded
 * artefact such as quoted-printable `token=3D…` can never be read as a link.
 * A link is read whole, where the recipient's client would follow it: the
 * href attributes of an HTML part and complete URLs of any other part. Every
 * link to the path must be exactly `?token=<token>` and the same one, so a
 * damaged link, or a message offering two different links, fails instead of
 * yielding the part of it that happens to work.
 */
export type AuthLinkPath = "/verify-email" | "/reset-password";

interface Part { headers: string; body: string }

function splitPart(text: string): Part {
  const end = text.search(/\r?\n\r?\n/);
  if (end === -1) return { headers: text, body: "" };
  return { headers: text.slice(0, end), body: text.slice(end).replace(/^\r?\n\r?\n/, "") };
}

/** A header's value, with folded continuation lines joined. */
function header(headers: string, name: string): string {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const line = unfolded.split(/\r?\n/).find((candidate) => candidate.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line ? line.slice(name.length + 1).trim() : "";
}

function decodeQuotedPrintable(text: string): string {
  const bytes = text.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

function decodeBody(part: Part): string {
  const encoding = header(part.headers, "Content-Transfer-Encoding").toLowerCase();
  if (encoding === "base64") return Buffer.from(part.body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (encoding === "quoted-printable") return decodeQuotedPrintable(part.body);
  return part.body;
}

interface Leaf { type: string; text: string }

function isMessageBodyPart(part: Part, contentType: string): boolean {
  const disposition = header(part.headers, "Content-Disposition");
  const kind = disposition.split(";", 1)[0].trim().toLowerCase();
  // Named inline parts are files too. Match the common RFC 2231 parameter forms.
  return (kind === "" || kind === "inline") &&
    !/(?:^|;)\s*filename(?:\*\d*)?\*?\s*=/i.test(disposition) &&
    !/(?:^|;)\s*name(?:\*\d*)?\*?\s*=/i.test(contentType);
}

/** Every leaf part of a MIME message: its media type (text/plain when unstated) and decoded text. */
function decodedLeaves(part: Part, bodyOnly = false): Leaf[] {
  const contentType = header(part.headers, "Content-Type");
  // Drop an attached container before descending, not only attached leaves.
  if (bodyOnly && !isMessageBodyPart(part, contentType)) return [];
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) return [{ type: contentType.split(";")[0].trim().toLowerCase() || "text/plain", text: decodeBody(part) }];
  return part.body.split(`--${boundary}`).slice(1)
    .filter((section) => !section.startsWith("--"))
    .flatMap((section) => decodedLeaves(splitPart(section.replace(/^\r?\n/, "")), bodyOnly));
}

/** The decoded text of every leaf part of a MIME message. */
function decodedTexts(part: Part): string[] {
  return decodedLeaves(part).map((leaf) => leaf.text);
}

/** Decoded message body parts, excluding attachments and their descendants. */
export function decodeCapturedMail(raw: string): readonly Leaf[] {
  return decodedLeaves(splitPart(raw), true);
}

/** An `<a …>` start tag; a quoted attribute value may hold '>' without ending it. */
const ANCHOR = /<a\s(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
/**
 * One attribute of a start tag, name by name: a name with an optional value,
 * double-, single- or un-quoted (an unquoted value runs to whitespace or '>'
 * and may hold '='). A stray quoted string is consumed whole, so text inside
 * any quoted value is never read as an attribute.
 */
const ATTRIBUTE = /"[^"]*"|'[^']*'|([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/** The value of the attribute named exactly `href` (the first, as a browser takes it), if any. */
function anchorHref(tag: string): string | undefined {
  for (const [, name, double, single, bare] of tag.slice(2, -1).matchAll(ATTRIBUTE)) {
    if (name?.toLowerCase() === "href") return double ?? single ?? bare ?? "";
  }
  return undefined;
}

/** Where a recipient's client would go: anchor hrefs of an HTML part, whole URLs (up to a space) of any other. */
function destinations(leaf: Leaf): string[] {
  if (leaf.type === "text/html") {
    return [...leaf.text.matchAll(ANCHOR)].flatMap(([tag]) => {
      const href = anchorHref(tag);
      return href === undefined ? [] : [unescapeHtml(href)];
    });
  }
  // A client links a URL whatever the case of its scheme.
  return leaf.text.match(/https?:\/\/[^\s<>"]+/gi) ?? [];
}

const unescapeHtml = (text: string) => text.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

export type MfaCodePurpose = "settings" | "login";
export interface MailedMfaCode { purpose: MfaCodePurpose; code: string }

/** The sentence services/emailService.ts sendMfaCodeEmail writes, once the tags are gone. */
const MFA_SENTENCE = /Your verification code (to change your two-step verification settings|for logging in) is: (\d{6})\b/g;

/**
 * AH-11: the one MFA code in the message and what it was sent for. As with
 * links, only decoded text is read, and two different codes fail.
 */
export function extractMfaCode(raw: string): MailedMfaCode {
  const found = new Set(decodedTexts(splitPart(raw))
    .map((text) => unescapeHtml(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " "))
    .flatMap((text) => [...text.matchAll(MFA_SENTENCE)])
    .map(([, reason, code]) => `${reason.startsWith("for") ? "login" : "settings"}:${code}`));
  if (found.size !== 1) throw new Error(`Expected exactly one MFA code in the message, found ${found.size}`);
  const [purpose, code] = [...found][0].split(":") as [MfaCodePurpose, string];
  return { purpose, code };
}

/** A destination as a URL, or undefined when it is not an absolute one (a relative link is not this origin's). */
function parsed(href: string): URL | undefined {
  try { return new URL(href); } catch { return undefined; }
}

/** The one `${origin}${path}?token=…` link in the message, as a URL. */
export function extractAuthLink(raw: string, origin: string, path: AuthLinkPath): URL {
  // A link to exactly this origin and path; a path that only shares the prefix (/verify-email-help) is another link.
  const candidates = decodedLeaves(splitPart(raw)).flatMap(destinations)
    .map((href) => ({ href, url: parsed(href) }))
    .filter(({ url }) => url?.origin === origin && url.pathname === path);
  const malformed = candidates.filter(({ href, url }) =>
    !/^\?token=[A-Za-z0-9_-]+$/.test(url!.search) || url!.hash !== "" || href !== `${origin}${path}${url!.search}`);
  if (malformed.length > 0) throw new Error(`Found ${malformed.length} malformed ${path} link(s) in the message`);
  const links = new Set(candidates.map(({ href }) => href));
  if (links.size !== 1) throw new Error(`Expected exactly one ${path} link in the message, found ${links.size}`);
  return new URL([...links][0]);
}
