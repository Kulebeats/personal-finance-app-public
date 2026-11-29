/**
 * AH-11: the production-mode profile's mail sink, as a spec reads it.
 *
 * The app mails each MFA code through its real SMTP path to the profile's
 * loopback sink (server/testing/smtp-sink.ts, `/__test/mail`). A spec counts
 * the codes a user has been sent, acts, then waits for exactly one more.
 */
import type { APIRequestContext } from "@playwright/test";
import { expect } from "../protected-test";
import { extractMfaCode, type MailedMfaCode, type MfaCodePurpose } from "../../server/testing/mail-link";
import type { CapturedMail } from "../../server/testing/smtp-sink";

const MAIL_WAIT_MS = 15_000;

function codeIn(mail: CapturedMail): MailedMfaCode | undefined {
  try { return extractMfaCode(mail.raw); } catch { return undefined; }
}

/** Every MFA code mailed to `email` so far, oldest first. Other mail (sign-in notices) is ignored. */
export async function mailedCodes(request: APIRequestContext, email: string): Promise<MailedMfaCode[]> {
  const response = await request.get("/__test/mail");
  expect(response.status(), "the mail sink is not mounted (production-mode profile only)").toBe(200);
  const { messages } = await response.json() as { messages: CapturedMail[] };
  return messages.filter((mail) => mail.to.includes(email))
    .map(codeIn).filter((code): code is MailedMfaCode => code !== undefined);
}

/** Waits for the one code mailed after the first `already`, checks what it is for, and returns it. */
export async function nextCode(request: APIRequestContext, email: string, purpose: MfaCodePurpose, already: number): Promise<string> {
  let codes: MailedMfaCode[] = [];
  await expect.poll(async () => (codes = await mailedCodes(request, email)).length, {
    timeout: MAIL_WAIT_MS, message: `exactly one new ${purpose} code must reach the sink`,
  }).toBe(already + 1);
  expect(codes[already].purpose).toBe(purpose);
  return codes[already].code;
}

/** Takes the mail provider down (every recipient refused) or brings it back. */
export async function setMailOutage(request: APIRequestContext, isDown: boolean): Promise<void> {
  const state = isDown ? "on" : "off";
  const response = await request.get(`/__test/mail/outage/${state}`);
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ outage: state });
}
