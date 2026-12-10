/**
 * The lock a restore replay puts on users whose password changed after the backup (owner decision
 * O4, 10 Dec 2026). A restored database holds their OLD password hash, which may be the one they
 * changed because it leaked. users.locked_until is set to this far-future instant; login refuses
 * it before checking the password, and only forgot-password (resetPassword) clears it.
 */
export const RESTORE_LOCK_UNTIL = new Date("9999-12-31T00:00:00.000Z");

export const RESTORE_LOCK_MESSAGE =
  "For your security, please set a new password: use \"Forgot password\" on the sign-in page.";

export function isRestoreLock(lockedUntil: Date | string | null | undefined): boolean {
  return lockedUntil != null && new Date(lockedUntil).getTime() >= RESTORE_LOCK_UNTIL.getTime();
}

/** What login says about a lock: a restore lock asks for a reset; a failed-login lock gives its minutes. */
export function lockoutMessage(lockedUntil: Date | string): string {
  if (isRestoreLock(lockedUntil)) return RESTORE_LOCK_MESSAGE;
  const remainingMinutes = Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 60000);
  return `Account is temporarily locked. Try again in ${remainingMinutes} minute(s).`;
}
