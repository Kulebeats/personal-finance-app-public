import { html, parse, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { decodeCapturedMail } from "./mail-link";

const INVITE_PATH = /^\/invite\/[a-f0-9]{64}$/;
const INVITE_ROUTE = /^\/invite(?:\/|$)/i;
const PLAIN_URL = /https?:\/\/[^\s<>"']+/gi;
const PLAIN_ACTION = /\bAccept here:\s*([^\s<>"']*)/gi;
const FALLBACK_LABEL = "If the button does not work, open this link:";

function* elements(parent: Tree.ParentNode): Iterable<Tree.Element> {
  for (const child of parent.childNodes) {
    if (!("tagName" in child)) continue;
    yield child;
    yield* elements(child);
  }
}

function textContent(node: Tree.ChildNode): string {
  if ("value" in node) return node.value;
  if (!("tagName" in node) || node.tagName === "script" || node.tagName === "style") return "";
  return node.childNodes.map(textContent).join("");
}

const displayText = (element: Tree.Element) => textContent(element).replace(/\s+/g, " ").trim();
const hrefOf = (element: Tree.Element) => element.attrs.find(attribute => attribute.name === "href")?.value;
const isHtmlAnchor = (element: Tree.Element) => element.namespaceURI === html.NS.HTML && element.tagName === "a";

function fallbackDestinations(label: Tree.Element): string[] {
  // The template puts the link in the next paragraph. Also read an inline link
  // if the label and link share a paragraph.
  const inline = [...elements(label)].filter(isHtmlAnchor);
  const siblings = label.parentNode?.childNodes ?? [];
  const next = siblings.slice(siblings.indexOf(label) + 1).find((node): node is Tree.Element => "tagName" in node);
  const links = inline.length ? inline : next?.tagName === "p" ? [...elements(next)].filter(isHtmlAnchor) : [];
  if (links.length !== 1) throw new Error("Expected one labelled invitation fallback link");
  const shown = displayText(links[0]);
  const href = hrefOf(links[0]) ?? "";
  return /^(?:https?:\/\/|\/)/i.test(shown) ? [href, shown] : [href];
}

function readHtmlDestinations(markup: string) {
  const document = parse(markup, {
    onParseError(error) {
      if (error.code === "duplicate-attribute") throw new Error("Invitation HTML contains a repeated attribute");
    },
  });
  const nodes = [...elements(document)];
  return {
    anchors: nodes.filter(element => element.tagName === "a").map(anchor => ({
      isButton: isHtmlAnchor(anchor) && displayText(anchor) === "Accept Invitation",
      href: hrefOf(anchor),
    })),
    labelled: nodes.filter(element => element.namespaceURI === html.NS.HTML &&
      element.tagName === "p" && displayText(element).startsWith(FALLBACK_LABEL)).flatMap(fallbackDestinations),
  };
}

function urlOf(value: string, base?: string): URL | undefined {
  try { return new URL(value, base); } catch { return undefined; }
}

function isInviteDestination(value: string, origin: string): boolean {
  const path = urlOf(value, origin)?.pathname;
  if (path === undefined) return /(?:^|\/)invite(?:\/|[?#]|$)/i.test(value);
  if (INVITE_ROUTE.test(path)) return true;
  try { return INVITE_ROUTE.test(decodeURIComponent(path)); } catch { return false; }
}

/** Read the single invitation action from decoded HTML in an SMTP sink capture. */
export function extractInvitationLink(raw: string, origin: string): URL {
  const configuredOrigin = urlOf(origin);
  if (configuredOrigin?.origin !== origin || !["http:", "https:"].includes(configuredOrigin.protocol)) {
    throw new Error("Expected a canonical HTTP invitation origin");
  }

  const parts = decodeCapturedMail(raw);
  const htmlLinks = parts.filter(part => part.type === "text/html").map(part => readHtmlDestinations(part.text));
  const plain = parts.filter(part => part.type === "text/plain");
  const htmlAnchors = htmlLinks.flatMap(part => part.anchors);
  const buttons = htmlAnchors.filter((anchor) => anchor.isButton);
  if (buttons.length !== 1) throw new Error("Expected exactly one Accept Invitation anchor");

  const href = buttons[0].href;
  const action = href === undefined ? undefined : urlOf(href);
  if (!action || !INVITE_PATH.test(action.pathname) || href !== `${origin}${action.pathname}`) {
    throw new Error("Accept Invitation anchor has an invalid destination");
  }

  // The plaintext template puts one sentence-ending period after the URL.
  const trimSentencePeriod = (value: string) => value.replace(/\.$/, "");
  const labelled = [
    ...htmlLinks.flatMap(part => part.labelled),
    ...plain.flatMap(part => [...part.text.matchAll(PLAIN_ACTION)].map(([, value]) => trimSentencePeriod(value))),
  ];
  const otherDestinations = [
    ...htmlAnchors.flatMap((anchor) => anchor.href === undefined ? [] : [anchor.href]),
    ...plain.flatMap(part => [...part.text.matchAll(PLAIN_URL)].map(([value]) => trimSentencePeriod(value))),
  ];
  if (labelled.some(value => value !== href) || otherDestinations.some((value) => value !== href && isInviteDestination(value, origin))) {
    throw new Error("Invitation message contains a conflicting destination");
  }

  return action;
}
