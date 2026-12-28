/**
 * A calendar date ("YYYY-MM-DD") as a notice shows it. Notices name the date,
 * not the days left: a retry can go out after the reader's midnight (NEW-15).
 */
export function noticeDate(date: string): string {
  return new Date(date).toLocaleDateString("en-ZM", { month: "short", day: "numeric", timeZone: "UTC" });
}
