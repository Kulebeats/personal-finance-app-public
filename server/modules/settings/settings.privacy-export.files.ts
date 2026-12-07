/**
 * Personal-data export files (R07.1, AH-08).
 *
 * Files live outside `uploads/`, so the `/uploads/*` static route can never
 * serve them; the only way out is the authenticated download handler. The
 * path is derived from the export id alone (validated as a UUID) and the
 * export's stored format, never from request input, and files are written
 * owner-read-only. Version 1 exports are `<id>.json`; version 2 exports (A-27)
 * are `<id>.zip`.
 *
 * Every writer in this file refuses an unsuitable root itself (inside
 * `uploads/`, or reaching it through a link), so the rule holds for the worker
 * that runs at boot or on a schedule, not only for the request that queued the
 * export. A worker never writes the final path directly: it stages bytes under
 * a name only its claim owns (`<id>.<claim token>.part`) and publishes them by
 * an atomic rename, so bytes left by an earlier attempt that never committed
 * neither block it nor are mistaken for a committed archive.
 */
// The shared fs.promises object (not a namespace binding), so a test can make an
// unlink fail without relying on platform file permissions.
import fs from "fs/promises";
import * as path from "path";
import { HttpError } from "../../core/errors";

export class ExportStorageUnavailableError extends HttpError {
  readonly statusCode = 503;
  readonly code = "EXPORT_STORAGE_UNAVAILABLE";
  constructor() { super("Data exports are temporarily unavailable. Please try again later."); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_MODE = 0o600;

export type PersonalExportFileFormat = "json" | "zip";
const FILE_FORMATS: readonly PersonalExportFileFormat[] = ["json", "zip"];

export function isPersonalExportFileFormat(value: unknown): value is PersonalExportFileFormat {
  return typeof value === "string" && (FILE_FORMATS as readonly string[]).includes(value);
}

/** Root directory; PERSONAL_EXPORT_DIR overrides the default. */
export function personalExportRoot(): string {
  const configured = process.env.PERSONAL_EXPORT_DIR;
  return path.resolve(configured && configured.trim() ? configured : path.join(process.cwd(), "private-exports", "personal-data"));
}

/**
 * "Nothing is at that path". A regular file in the middle of a path reports ENOTDIR on Linux where
 * Windows reports ENOENT; both mean the same here, so neither may depend on the platform.
 */
const ABSENT_ERRNO: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
/** The path cannot be resolved here, so it cannot be shown to sit outside `uploads/`: refuse it. */
const UNRESOLVABLE_ERRNO: ReadonlySet<string> = new Set(["EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

function errnoOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function isAbsentPathError(error: unknown): boolean {
  const code = errnoOf(error);
  return code !== undefined && ABSENT_ERRNO.has(code);
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The deepest existing ancestor of a path, resolved through links. */
async function realAncestor(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      return path.join(await fs.realpath(current), path.relative(current, target));
    } catch (error) {
      if (!isAbsentPathError(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) return target;
      current = parent;
    }
  }
}

/** Why the root may not hold exports (inside `uploads/`, which `/uploads/*` serves), or null. */
export async function personalExportRootProblem(): Promise<string | null> {
  const uploads = path.resolve(process.cwd(), "uploads");
  const root = personalExportRoot();
  if (isInside(root, uploads)) return "PERSONAL_EXPORT_DIR is inside uploads/, which /uploads/* serves";
  try {
    if (isInside(await realAncestor(root), await realAncestor(uploads))) {
      return "PERSONAL_EXPORT_DIR is inside uploads/, which /uploads/* serves";
    }
  } catch (error) {
    const code = errnoOf(error);
    // An errno with no reading here (EIO, ...) is not swallowed: it fails loudly.
    if (code === undefined || !UNRESOLVABLE_ERRNO.has(code)) throw error;
    return `PERSONAL_EXPORT_DIR cannot be resolved (${code})`;
  }
  return null;
}

/** Fail closed: every write in this file starts here. */
async function assertPersonalExportRoot(): Promise<void> {
  if (await personalExportRootProblem()) throw new ExportStorageUnavailableError();
}

function exportFilePath(exportId: string, format: PersonalExportFileFormat): string {
  if (!UUID.test(exportId)) throw new Error("Invalid export id");
  if (!isPersonalExportFileFormat(format)) throw new Error("Invalid export file format");
  return path.join(personalExportRoot(), `${exportId.toLowerCase()}.${format}`);
}

export async function writePersonalExportFile(
  exportId: string, bytes: Buffer, format: PersonalExportFileFormat = "json",
): Promise<void> {
  const target = exportFilePath(exportId, format);
  await assertPersonalExportRoot();
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, bytes, { flag: "wx", mode: FILE_MODE });
}

const PART_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.part$/i;

function partPath(exportId: string, claimToken: string): string {
  if (!UUID.test(exportId) || !UUID.test(claimToken)) throw new Error("Invalid export or claim id");
  return path.join(personalExportRoot(), `${exportId.toLowerCase()}.${claimToken.toLowerCase()}.part`);
}

/** Write attempt-owned bytes next to the final path; nothing is visible to a download yet. */
export async function stagePersonalExportFile(exportId: string, claimToken: string, bytes: Buffer): Promise<void> {
  const target = partPath(exportId, claimToken);
  await assertPersonalExportRoot();
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, bytes, { flag: "wx", mode: FILE_MODE });
}

/**
 * Atomically move staged bytes to the export's final path. Only the claim that
 * holds the export's row lock calls this, so whatever sat at the path before is
 * an uncommitted leftover and is replaced.
 */
export async function publishStagedPersonalExportFile(
  exportId: string, claimToken: string, format: PersonalExportFileFormat,
): Promise<void> {
  await assertPersonalExportRoot();
  await fs.rename(partPath(exportId, claimToken), exportFilePath(exportId, format));
}

/** Remove only the published file at an export's final path (never anyone's staged bytes); already missing is fine. */
export async function removePublishedPersonalExportFile(exportId: string, format: PersonalExportFileFormat): Promise<void> {
  try {
    await fs.unlink(exportFilePath(exportId, format));
  } catch (error) {
    if (!isAbsentPathError(error)) throw error;
  }
}

/** Remove one claim's staged bytes; already missing is fine. */
export async function removeStagedPersonalExportFile(exportId: string, claimToken: string): Promise<void> {
  try {
    await fs.unlink(partPath(exportId, claimToken));
  } catch (error) {
    if (!isAbsentPathError(error)) throw error;
  }
}

function exportIdOf(name: string): string | null {
  const part = PART_NAME.exec(name);
  if (part) return part[1].toLowerCase();
  const format = FILE_FORMATS.find(candidate => name.endsWith(`.${candidate}`));
  const exportId = format ? name.slice(0, -(format.length + 1)) : "";
  return format && UUID.test(exportId) ? exportId.toLowerCase() : null;
}

/**
 * Export files in the root (`<uuid>.json`, `<uuid>.zip` or a staged `<uuid>.<uuid>.part`), one entry per
 * export with its newest last-modified time; none when the root is missing.
 */
export async function listPersonalExportFiles(): Promise<{ exportId: string; modifiedAt: Date }[]> {
  let names: string[];
  try {
    names = await fs.readdir(personalExportRoot());
  } catch (error) {
    if (isAbsentPathError(error)) return [];
    throw error;
  }
  const files = new Map<string, Date>();
  for (const name of names) {
    const exportId = exportIdOf(name);
    if (!exportId) continue;
    try {
      const stats = await fs.stat(path.join(personalExportRoot(), name));
      const seen = files.get(exportId);
      if (stats.isFile() && (!seen || stats.mtime > seen)) files.set(exportId, stats.mtime);
    } catch (error) {
      if (!isAbsentPathError(error)) throw error;
    }
  }
  return [...files].map(([exportId, modifiedAt]) => ({ exportId, modifiedAt }));
}

export async function readPersonalExportFile(
  exportId: string, format: PersonalExportFileFormat = "json",
): Promise<Buffer> {
  return fs.readFile(exportFilePath(exportId, format));
}

/** Remove an export's file in every format, and any bytes staged for it; an already-missing file is not an error. */
export async function removePersonalExportFile(exportId: string): Promise<void> {
  const root = personalExportRoot();
  let names: string[] = [];
  try {
    names = await fs.readdir(root);
  } catch (error) {
    if (!isAbsentPathError(error)) throw error;
  }
  for (const name of names) {
    if (PART_NAME.exec(name)?.[1].toLowerCase() !== exportId.toLowerCase()) continue;
    try {
      await fs.unlink(path.join(root, name));
    } catch (error) {
      if (!isAbsentPathError(error)) throw error;
    }
  }
  for (const format of FILE_FORMATS) {
    try {
      await fs.unlink(exportFilePath(exportId, format));
    } catch (error) {
      if (!isAbsentPathError(error)) throw error;
    }
  }
}
