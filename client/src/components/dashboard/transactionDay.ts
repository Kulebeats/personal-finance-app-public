/** A transaction's calendar day as a local date, so it never shifts by the browser's offset from UTC. */
export function transactionDay(value: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
}
