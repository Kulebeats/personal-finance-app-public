import { isCanonicalImportDate } from "@shared/import-date";

/** A stored DATE has no viewer-zone offset. Timestamp labels keep the caller's options. */
export function goalTargetDateFormatOptions(
  value: string,
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormatOptions | undefined {
  return !value.startsWith("0000-") && isCanonicalImportDate(value)
    ? { ...options, timeZone: "UTC" }
    : options;
}
