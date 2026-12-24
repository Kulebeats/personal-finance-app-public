/**
 * Personal-data export storage readiness (R07.1, AH-08).
 *
 * The export directory (PERSONAL_EXPORT_DIR) must exist or be creatable, be
 * writable by the app user, and sit outside `uploads/` so `/uploads/*` can
 * never serve it. Boot logs a clear error when it is not; the app still starts
 * and POST /privacy/export answers 503 EXPORT_STORAGE_UNAVAILABLE instead of a
 * generic 500. Nothing is written to the database before the check passes.
 */
import { constants as fsConstants } from "fs";
import * as fs from "fs/promises";
import { logger } from "../../utils/logger";
import { ExportStorageUnavailableError, personalExportRoot, personalExportRootProblem } from "./settings.privacy-export.files";

export { ExportStorageUnavailableError };

const DIRECTORY_MODE = 0o700;

/**
 * Failures of the readiness probe (resolve, create, access) that mean the store is unusable. Only
 * these operating-system errnos count: a coded error from the runtime itself (ERR_INVALID_ARG_TYPE,
 * a custom code) is a defect and must not be reported as a storage outage.
 */
const STORAGE_PROBE_ERRNO: ReadonlySet<string> = new Set([
  "EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "ENOTDIR", "ENOENT", "ELOOP", "ENAMETOOLONG", "EIO", "EEXIST", "EISDIR",
]);

/**
 * Why the export directory is unusable, or null when it is ready. Every probe, the path and link
 * containment check included, runs inside one boundary: a filesystem failure becomes a reason here,
 * so the request answers the typed 503 and the boot check reports it, never a generic 500. A failure
 * that is not a known filesystem errno propagates.
 */
export async function personalExportStorageProblem(): Promise<string | null> {
  const root = personalExportRoot();
  try {
    const unsafe = await personalExportRootProblem();
    if (unsafe) return unsafe;
    await fs.mkdir(root, { recursive: true, mode: DIRECTORY_MODE });
    await fs.access(root, fsConstants.W_OK | fsConstants.X_OK);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Only a known operating-system errno is a reason; anything else is a defect and propagates.
    if (typeof code !== "string" || !STORAGE_PROBE_ERRNO.has(code)) throw error;
    return `cannot resolve, create or write the directory (${code})`;
  }
}

/** Boot: log a clear operator error when exports cannot work. Never throws. */
export async function checkPersonalExportStorageAtBoot(): Promise<boolean> {
  try {
    const problem = await personalExportStorageProblem();
    if (problem) {
      logger.error("Personal-data exports are unavailable: set PERSONAL_EXPORT_DIR to a persistent directory the app user owns (mode 0700)",
        { root: personalExportRoot(), problem });
    }
    return problem === null;
  } catch (error) {
    logger.error("Personal-data export storage check failed", {}, error instanceof Error ? error : new Error(String(error)));
    return false;
  }
}

/** Request path: refuse before any database work when the store is unusable. */
export async function assertPersonalExportStorage(): Promise<void> {
  const problem = await personalExportStorageProblem();
  if (!problem) return;
  logger.error("Personal-data export refused: storage unavailable", { root: personalExportRoot(), problem });
  throw new ExportStorageUnavailableError();
}

/** Operational I/O failures during staging or publication can use the worker's retry budget. */
const STORAGE_WRITE_ERRNO: ReadonlySet<string> = new Set([
  ...STORAGE_PROBE_ERRNO, "EBUSY", "EAGAIN", "EINTR", "EMFILE", "ENFILE", "ETIMEDOUT", "ESTALE", "EXDEV", "EFBIG",
]);

export class ExportStorageWriteError extends ExportStorageUnavailableError {}

export function asStorageWriteFailure(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (!code || !STORAGE_WRITE_ERRNO.has(code)) return error;
  logger.error("Personal-data export file write failed", { root: personalExportRoot(), code });
  return new ExportStorageWriteError();
}
