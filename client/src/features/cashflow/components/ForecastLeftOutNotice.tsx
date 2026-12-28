import { Link } from "wouter";

/** Says how many recurring items a forecast leaves out because their currency was never confirmed. */
export function ForecastLeftOutNotice({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {count === 1
        ? "1 recurring item isn't in this forecast because its currency isn't confirmed. "
        : `${count} recurring items aren't in this forecast because their currency isn't confirmed. `}
      <Link href="/recurring" className="underline underline-offset-4">Edit in Recurring to confirm</Link>
    </p>
  );
}
