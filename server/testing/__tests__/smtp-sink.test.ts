import nodemailer from "nodemailer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSmtpSink, type SmtpSink } from "../smtp-sink";
import { extractAuthLink, extractMfaCode } from "../mail-link";

const ORIGIN = "http://127.0.0.1:5000";
const TOKEN = "a".repeat(64);

let sink: SmtpSink | undefined;
afterEach(async () => { await sink?.close(); sink = undefined; });

/** The same transport shape services/emailService.ts builds from SMTP_* settings. */
function transportTo(port: number) {
  return nodemailer.createTransport({ host: "127.0.0.1", port, secure: false, auth: { user: "sink", pass: "sink" } });
}

describe("AH-03 SMTP sink", () => {
  it("captures a message sent through nodemailer's SMTP transport, link intact", async () => {
    sink = await startSmtpSink();
    const link = `${ORIGIN}/verify-email?token=${TOKEN}`;
    // A long HTML line, so quoted-printable soft breaks land inside the link.
    await transportTo(sink.port).sendMail({
      from: "no-reply@example.test", to: "sink-user@example.invalid", subject: "Verify your email",
      html: `<p>${"padding ".repeat(20)}<a href="${link}">Verify my email</a></p>`, text: `Please verify your email: ${link}`,
    });

    const [mail] = sink.messages();
    expect(sink.messages()).toHaveLength(1);
    expect(mail.to).toEqual(["sink-user@example.invalid"]);
    expect(mail.raw).toContain("Subject: Verify your email");
    expect(mail.raw).toContain("Content-Transfer-Encoding: quoted-printable");
    expect(mail.raw).toContain("token=3D");
    expect(extractAuthLink(mail.raw, ORIGIN, "/verify-email").href).toBe(link);
  });

  it("reads a link from an HTML-only base64 message and refuses a message with two different links", async () => {
    sink = await startSmtpSink();
    const link = `${ORIGIN}/reset-password?token=${TOKEN}`;
    await transportTo(sink.port).sendMail({
      from: "no-reply@example.test", to: "sink-user@example.invalid", subject: "Reset",
      html: `<a href="${link}">Reset Password</a> — é`, textEncoding: "base64",
    });
    await transportTo(sink.port).sendMail({
      from: "no-reply@example.test", to: "sink-user@example.invalid", subject: "Two",
      text: `${link} ${ORIGIN}/reset-password?token=${"b".repeat(64)}`,
    });

    const [reset, two] = sink.messages();
    expect(reset.raw).toContain("Content-Transfer-Encoding: base64");
    expect(reset.raw).not.toContain(link);
    expect(extractAuthLink(reset.raw, ORIGIN, "/reset-password").href).toBe(link);
    expect(() => extractAuthLink(two.raw, ORIGIN, "/reset-password")).toThrow(/exactly one/);
    expect(() => extractAuthLink(reset.raw, ORIGIN, "/verify-email")).toThrow(/found 0/);
  });
});

describe("AH-03 the app's own auth mails through the sink", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it("yields the one link from the real reset and verification mails", async () => {
    sink = await startSmtpSink();
    // As startProfileMailSink sets them; test mode never sends.
    Object.assign(process.env, { NODE_ENV: "development", APP_URL: ORIGIN, SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(sink.port), SMTP_SECURE: "false", SMTP_USER: "sink", SMTP_PASS: "sink", SMTP_FROM: "no-reply@example.test" });
    vi.resetModules();
    const { sendPasswordResetEmail } = await import("../../services/emailService");
    const { authEmailService } = await import("../../modules/auth/auth.email.service");

    expect(await sendPasswordResetEmail("sink-user@example.invalid", TOKEN)).toBe(true);
    const [mail] = sink.messages();
    expect(mail.to).toEqual(["sink-user@example.invalid"]);
    expect(extractAuthLink(mail.raw, ORIGIN, "/reset-password").href).toBe(`${ORIGIN}/reset-password?token=${TOKEN}`);

    await authEmailService.sendVerificationEmail("sink-user@example.invalid", TOKEN);
    expect(sink.messages()).toHaveLength(2);
    expect(extractAuthLink(sink.messages()[1].raw, ORIGIN, "/verify-email").href).toBe(`${ORIGIN}/verify-email?token=${TOKEN}`);
  });
});

describe("AH-11 outage and MFA codes through the sink", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it("refuses every recipient during an outage, so the app's real send fails, then delivers once it is over", async () => {
    sink = await startSmtpSink();
    Object.assign(process.env, { NODE_ENV: "development", APP_URL: ORIGIN, SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(sink.port), SMTP_SECURE: "false", SMTP_USER: "sink", SMTP_PASS: "sink", SMTP_FROM: "no-reply@example.test" });
    vi.resetModules();
    const { sendMfaCodeEmail } = await import("../../services/emailService");

    sink.setOutage(true);
    expect(await sendMfaCodeEmail("sink-user@example.invalid", "123456", "Sink User", "settings")).toBe(false);
    expect(sink.messages()).toHaveLength(0);

    sink.setOutage(false);
    expect(await sendMfaCodeEmail("sink-user@example.invalid", "654321", "Sink User", "settings")).toBe(true);
    expect(await sendMfaCodeEmail("sink-user@example.invalid", "024680", "Sink User")).toBe(true);
    const [settings, login] = sink.messages();
    expect(extractMfaCode(settings.raw)).toEqual({ purpose: "settings", code: "654321" });
    expect(extractMfaCode(login.raw)).toEqual({ purpose: "login", code: "024680" });
    const twoCodes = "Subject: Two\r\n\r\nYour verification code for logging in is: 111111. Your verification code for logging in is: 222222.";
    expect(() => extractMfaCode(twoCodes)).toThrow(/exactly one/);
    expect(() => extractMfaCode("Subject: None\r\n\r\nNo code here.")).toThrow(/found 0/);
  });
});
