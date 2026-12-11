import { useNow } from "../lib/hooks";
import { formatDateTime, timeAgo } from "../lib/format";

/** "5m ago" that keeps itself current; the full local date and time is in its tooltip. */
export function TimeAgo({ iso, never = "never", className }: { iso: string | null | undefined; never?: string; className?: string }) {
  const now = useNow();
  if (!iso) return <span className={className}>{never}</span>;
  return (
    <time className={className} dateTime={iso} data-tip={formatDateTime(iso)}>
      {timeAgo(iso, now)}
    </time>
  );
}

/** A date and time in the browser's locale. */
export function DateTime({ iso, dateOnly, className }: { iso: string | null | undefined; dateOnly?: boolean; className?: string }) {
  if (!iso) return <span className={className}>–</span>;
  return (
    <time className={className} dateTime={iso}>
      {formatDateTime(iso, dateOnly)}
    </time>
  );
}
