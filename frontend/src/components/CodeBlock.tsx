import { useState } from "react";
import { Copy } from "lucide-react";

/** Preformatted text with a copy button. */
export function CodeBlock({ children, className = "" }: { children: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`code-block ${className}`}>
      <pre>
        <code>{children}</code>
      </pre>
      <button
        type="button"
        className="ghost icon"
        aria-label="Copy"
        title="Copy"
        onClick={() => {
          navigator.clipboard?.writeText(children);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        {copied ? "✓" : <Copy />}
      </button>
    </div>
  );
}
