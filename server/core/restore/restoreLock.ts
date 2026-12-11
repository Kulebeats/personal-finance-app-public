/**
 * The locks a restore replay puts on users (owner decisions O4 and 10 Dec 2026; Codex HOLD 11 Dec).
 * A restored database holds a user's OLD password hash, address and two-step state, any of which
 * they may have changed because it leaked. users.locked_until is set to a far-future instant that
 * login refuses before checking the password:
 * - RESTORE_LOCK_UNTIL: the user's own forgot-password (resetPassword) clears it.
 * - RESTORE_HOLD_UNTIL: forgot-password issues nothing; the account waits for an operator, who
 *   reconciles it against trusted evidence (restoreRelease.ts). Used when a reset link to the
 *   restored address would not prove control: an erasure that may have committed, and, when the
 *   owner chooses, an address changed after the backup.
 * Neither can be lifted by admin unlock or by any e-mailed link.
 */
export const RESTORE_LOCK_UNTIL = new Date("9999-12-31T00:00:00.000Z");
export const RESTORE_HOLD_UNTIL = new Date("9999-12-30T00:00:00.000Z");

/** The security-audit reason an operator release writes; its `resolves` lists the log record ids. */
export const RESTORE_RELEASE_REASON = "restore_release";

export const RESTORE_LOCK_MESSAGE =
  "For your security, please set a new password: use \"Forgot password\" on the sign-in page.";
export const RESTORE_HOLD_MESSAGE =
  "This account is on hold after a service restore and cannot be signed in to yet.";

const time = (value: Date | string) => new Date(value).getTime();

/** Either restore lock: refused at login, by admin unlock and by every e-mailed link. */
export function isRestoreLock(lockedUntil: Date | string | null | undefined): boolean {
  return lockedUntil != null && time(lockedUntil) >= RESTORE_HOLD_UNTIL.getTime();
}

/** The operator hold: forgot-password and reset links do nothing until an operator releases it. */
export function isRestoreHold(lockedUntil: Date | string | null | undefined): boolean {
  return lockedUntil != null && time(lockedUntil) === RESTORE_HOLD_UNTIL.getTime();
}

/** What login says about a lock: a restore lock asks for a reset; a failed-login lock gives its minutes. */
export function lockoutMessage(lockedUntil: Date | string): string {
  if (isRestoreHold(lockedUntil)) return RESTORE_HOLD_MESSAGE;
  if (isRestoreLock(lockedUntil)) return RESTORE_LOCK_MESSAGE;
  const remainingMinutes = Math.ceil((time(lockedUntil) - Date.now()) / 60000);
  return `Account is temporarily locked. Try again in ${remainingMinutes} minute(s).`;
}
