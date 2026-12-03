import nodemailer from "nodemailer";
import { describe, expect, it } from "vitest";
import { buildInvitationEmailTemplate } from "../../modules/household/invitations.email-template";
import { extractInvitationLink } from "../invite-mail-link";

const origin = "http://127.0.0.1:8123";
const code = "ab".repeat(32);
const link = `${origin}/invite/${code}`;
const otherLink = `${origin}/invite/${"cd".repeat(32)}`;
const foreignLink = `https://other.example.test/invite/${code}`;
const wrongRoute = `${origin}/join/${code}`;
const button = (href: string) => `<a href="${href}">Accept Invitation</a>`;
const fallback = (href: string, shown = href) =>
  `<p>If the button does not work, open this link:</p><p><a href="${href}">${shown}</a></p>`;
const htmlMail = (markup: string, encoding = "7bit") => [
  "Content-Type: text/html; charset=utf-8",
  `Content-Transfer-Encoding: ${encoding}`,
  "",
  markup,
].join("\r\n");

function alternative(markup: string, text: string): string {
  return [
    "MIME-Version: 1.0", "Content-Type: multipart/alternative;", ' boundary="fixture-boundary"', "",
    "--fixture-boundary", "Content-Type: text/plain; charset=utf-8", "", text,
    "--fixture-boundary", htmlMail(markup), "--fixture-boundary--", "",
  ].join("\r\n");
}

function mixed(...parts: string[]): string {
  return ["Content-Type: multipart/mixed; boundary=outer-fixture", "",
    ...parts.flatMap(part => ["--outer-fixture", part]), "--outer-fixture--", ""].join("\r\n");
}

describe("R03 delivered invitation link", () => {
  it("reads the real invitation button from Nodemailer's MIME despite the plaintext sentence period", async () => {
    const expiresAt = new Date("2026-04-01T12:00:00.000Z");
    const html = buildInvitationEmailTemplate({
      inviterName: "Synthetic Inviter",
      householdName: "Synthetic Household",
      role: "member",
      inviteUrl: link,
      expiresAt,
      recipientEmail: "invitee@example.invalid",
    });
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
    const sent = await transport.sendMail({
      from: "sender@example.invalid", to: "invitee@example.invalid", subject: "Household invitation", html,
      text: `Synthetic Inviter invited you to join Synthetic Household as member. Accept here: ${link}. Expires on ${expiresAt.toISOString()}.`,
    });
    if (!Buffer.isBuffer(sent.message)) throw new Error("Expected an in-memory MIME message");
    expect(extractInvitationLink(sent.message.toString("utf8"), origin).href === link).toBe(true);
  });

  it("decodes quoted-printable soft wraps in a real href", () => {
    const markup = `<a title=3D"not href='ignored' >" href=3D"${origin}/in=\r\nvite/${code}"><strong>Accept</strong> Invitation</a>`;
    expect(extractInvitationLink(htmlMail(markup, "quoted-printable"), origin).href === link).toBe(true);
  });

  it("decodes base64 and HTML entities without treating comments or data-href as links", () => {
    const markup = `<!-- ${button(foreignLink)} --><a data-href="${foreignLink}" href=${link}>Accept&nbsp;Invitation</a>`;
    expect(extractInvitationLink(htmlMail(Buffer.from(markup).toString("base64"), "base64"), origin).href === link)
      .toBe(true);
  });

  it.each([
    ["plaintext only", `Content-Type: text/plain\r\n\r\nAccept here: ${link}.`],
    ["fallback link only", htmlMail(`<a href="${link}">Open this link</a>`)],
    ["comment only", htmlMail(`<!-- ${button(link)} -->`)],
    ["script text only", htmlMail(`<script>const fake = '${button(link)}';</script>`)],
    ["two buttons with the same target", htmlMail(button(link) + button(link))],
  ])("requires one genuine action anchor for %s", (_label, raw) => {
    expect(() => extractInvitationLink(raw, origin)).toThrow("Expected exactly one Accept Invitation anchor");
  });

  it.each([
    ["foreign origin", foreignLink],
    ["relative path", new URL(link).pathname],
    ["trailing slash", link + "/"],
    ["query", link + "?next=ignored"],
    ["fragment", link + "#ignored"],
    ["short code", link.slice(0, -1)],
    ["upper-case code", `${origin}/invite/${code.toUpperCase()}`],
    ["encoded code", `${origin}/invite/%61${code.slice(1)}`],
    ["normalized traversal", `${origin}/detail/..${new URL(link).pathname}`],
    ["whitespace", ` ${link}`],
    ["user information", link.replace("://", "://fixture@")],
  ])("rejects an invalid action destination with %s", (_label, href) => {
    expect(() => extractInvitationLink(htmlMail(button(href)), origin))
      .toThrow("Accept Invitation anchor has an invalid destination");
  });

  it.each([
    ["different HTML code", alternative(button(link) + `<a href="${otherLink}">Fallback</a>`, "")],
    ["foreign HTML origin", htmlMail(button(link) + `<a href="${foreignLink}">Fallback</a>`)],
    ["different plaintext code", alternative(button(link), `Accept here: ${otherLink}.`)],
    ["foreign plaintext origin", alternative(button(link), `Accept here: ${foreignLink}.`)],
    ["alternate encoded route", htmlMail(button(link) + `<a href="${foreignLink.replace("/invite/", "/%69nvite/")}">Fallback</a>`)],
  ])("rejects conflicting invite targets from %s", (_label, raw) => {
    expect(() => extractInvitationLink(raw, origin)).toThrow("Invitation message contains a conflicting destination");
  });

  it.each([
    ["plaintext address", alternative(button(link), `Accept here: ${wrongRoute}.`)],
    ["plaintext relative address", alternative(button(link), `Accept here: ${new URL(wrongRoute).pathname}.`)],
    ["labelled HTML href", htmlMail(button(link) + fallback(wrongRoute))],
    ["labelled HTML visible address", htmlMail(button(link) + fallback(link, wrongRoute))],
  ])("rejects a different route in the explicit %s", (_label, raw) => {
    expect(() => extractInvitationLink(raw, origin)).toThrow("Invitation message contains a conflicting destination");
  });

  it("does not treat an unrelated, unlabelled link as an invitation fallback", () => {
    const raw = alternative(button(link) + fallback(link) + `<a href="${wrongRoute}">Help</a>`,
      `Accept here: ${link}. See also ${wrongRoute}.`);
    expect(extractInvitationLink(raw, origin).href === link).toBe(true);
  });

  it.each([
    ["an attachment", `Content-Disposition: attachment; filename="invite.html"\r\n${htmlMail(button(link))}`],
    ["a named inline part", `Content-Disposition: inline;\r\n filename*=utf-8''invite.html\r\n${htmlMail(button(link))}`],
    ["an attached multipart container", `Content-Disposition: attachment\r\n${alternative(button(link), `Accept here: ${link}.`)}`],
  ])("does not acquire an invitation action from %s", (_label, attached) => {
    const plain = `Content-Type: text/plain\r\n\r\nAccept here: ${link}.`;
    expect(() => extractInvitationLink(mixed(plain, attached), origin)).toThrow("Expected exactly one Accept Invitation anchor");
  });

  it("keeps the real message-body action when an attachment contains a different invitation", () => {
    const attached = `Content-Disposition: attachment\r\n${htmlMail(button(otherLink) + fallback(otherLink))}`;
    const raw = mixed(alternative(button(link) + fallback(link), `Accept here: ${link}.`), attached);
    expect(extractInvitationLink(raw, origin).href === link).toBe(true);
  });

  it("rejects duplicate HTML attributes even if a browser would use the first", () => {
    const markup = `<a href="${link}" HREF="${foreignLink}">Accept Invitation</a>`;
    expect(() => extractInvitationLink(htmlMail(markup), origin))
      .toThrow("Invitation HTML contains a repeated attribute");
  });

  it("requires a canonical configured origin", () => {
    expect(() => extractInvitationLink(htmlMail(button(link)), origin + "/anything"))
      .toThrow("Expected a canonical HTTP invitation origin");
  });
});
