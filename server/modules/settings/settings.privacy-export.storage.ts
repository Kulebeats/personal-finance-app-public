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
/** Write failures that mean the store is unusable, not that this export is bad. */
const STORAGE_WRITE_ERRNO = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "ENOTDIR", "ENOENT"]);

/**
 * Why the export directory is unusable, or null when it is ready. Every probe, the path and link
 * containment check included, runs inside one boundary: whatever it throws becomes a reason here,
 * so the request answers the typed 503 and the boot check reports it, never a generic 500.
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
    // A filesystem failure carries an errno code and is a reason; anything else is a defect and propagates.
    if (typeof code !== "string") throw error;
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

/** A file write that failed for a storage reason becomes the same 503; anything else is unchanged. */
export function asStorageFailure(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (!code || !STORAGE_WRITE_ERRNO.has(code)) return error;
  logger.error("Personal-data export file write failed", { root: personalExportRoot(), code });
  return new ExportStorageUnavailableError();
}
