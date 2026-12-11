import type { ReactNode } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";

/** A grey placeholder while something loads. `lines` text lines, or one block of `height` px. */
export function Skeleton({ lines = 3, height, className = "" }: { lines?: number; height?: number; className?: string }) {
  if (height) return <div className={`skeleton block ${className}`} style={{ height }} aria-hidden />;
  return (
    <div className={`skeleton-lines ${className}`} aria-hidden>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skeleton line" />
      ))}
    </div>
  );
}

/** Page-sized loading state: a title bar and a few panels, announced to screen readers. */
export function PageSkeleton({ cards = 0, panels = 1 }: { cards?: number; panels?: number }) {
  return (
    <div className="page-skeleton" role="status" aria-label="Loading">
      {cards > 0 && (
        <div className="skeleton-cards">
          {Array.from({ length: cards }, (_, i) => (
            <div key={i} className="skeleton block card-size" />
          ))}
        </div>
      )}
      {Array.from({ length: panels }, (_, i) => (
        <div key={i} className="glass panel">
          <Skeleton lines={4} />
        </div>
      ))}
    </div>
  );
}

/** Nothing here yet: says so and what to do next. */
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon?: ReactNode;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      {icon}
      {title && <div className="empty-title">{title}</div>}
      {children && <div className="empty-text">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

/** Something failed to load: the reason and a way to try again. */
export function ErrorState({
  error,
  onRetry,
  title = "Couldn't load this",
  inline,
}: {
  error: string;
  onRetry?: () => void;
  title?: string;
  inline?: boolean;
}) {
  return (
    <div className={`error-state ${inline ? "inline" : "glass panel"}`} role="alert">
      <AlertTriangle />
      <div className="grow">
        <div className="strong">{title}</div>
        <div className="subtle">{error}</div>
      </div>
      {onRetry && (
        <button onClick={onRetry}>
          <RotateCw /> Try again
        </button>
      )}
    </div>
  );
}
