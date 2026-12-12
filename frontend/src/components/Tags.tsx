import { useId, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { Tag, X } from "lucide-react";
import { useApi } from "../lib/hooks";
import type { TagCount } from "../lib/api";

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Every tag in use (services, docs and, for editors, passwords), for suggestions and filters. */
export function useTags() {
  return useApi<TagCount[]>("/tags");
}

/**
 * Tags as removable chips plus a text box. Enter or comma adds what's typed; Backspace in the
 * empty box removes the last one. Suggestions come from every tag already in use.
 */
export function TagInput({
  value,
  onChange,
  placeholder = "docker, media…",
  label = "Tags",
}: {
  value: string[];
  onChange: (tags: string[]) => void;
  placeholder?: string;
  label?: string;
}) {
  const [text, setText] = useState("");
  const { data } = useTags();
  const listId = useId();
  const add = (raw: string) => {
    const parts = raw
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const next = [...value];
    for (const t of parts) if (!next.some((x) => same(x, t))) next.push(t);
    onChange(next);
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if ((e.key === "Enter" || e.key === ",") && text.trim()) {
      e.preventDefault();
      add(text);
    } else if (e.key === "Backspace" && !text && value.length) {
      onChange(value.slice(0, -1));
    }
  };
  const suggestions = (data ?? []).filter((t) => !value.some((v) => same(v, t.tag)));
  return (
    <div className="tag-input" role="group" aria-label={label}>
      {value.map((t) => (
        <span key={t} className="pill tag">
          {t}
          <button
            type="button"
            className="ghost icon xs"
            aria-label={`Remove tag ${t}`}
            onClick={() => onChange(value.filter((x) => x !== t))}
          >
            <X />
          </button>
        </span>
      ))}
      <input
        value={text}
        list={listId}
        aria-label={`Add a tag to ${label.toLowerCase()}`}
        placeholder={value.length ? "" : placeholder}
        onChange={(e) => {
          const v = e.target.value;
          // Picking a suggestion from the list fills the box with exactly that tag.
          if (suggestions.some((s) => s.tag === v)) add(v);
          else setText(v);
        }}
        onKeyDown={onKey}
        onBlur={() => text.trim() && add(text)}
      />
      <datalist id={listId}>
        {suggestions.map((t) => (
          <option key={t.tag} value={t.tag} />
        ))}
      </datalist>
    </div>
  );
}

/** Read-only tag pills. With ``to``, each links somewhere (e.g. the Documents page filtered by it). */
export function TagPills({ tags, to, highlight = [] }: { tags: string[]; to?: (tag: string) => string; highlight?: string[] }) {
  if (!tags.length) return null;
  return (
    <span className="tag-pills">
      {tags.map((t) => {
        const cls = `pill tag ${highlight.some((h) => same(h, t)) ? "on" : ""}`;
        return to ? (
          <Link key={t} className={cls} to={to(t)}>
            <Tag size={11} aria-hidden /> {t}
          </Link>
        ) : (
          <span key={t} className={cls}>
            <Tag size={11} aria-hidden /> {t}
          </span>
        );
      })}
    </span>
  );
}

/** A row of toggle chips to filter by one tag (or none). */
export function TagFilter({ tags, value, onChange }: { tags: string[]; value: string; onChange: (tag: string) => void }) {
  if (!tags.length) return null;
  return (
    <div className="row wrap gap-6 tag-filter" role="group" aria-label="Filter by tag">
      <button className={`chip ${!value ? "on" : ""}`} aria-pressed={!value} onClick={() => onChange("")}>
        All
      </button>
      {tags.map((t) => (
        <button
          key={t}
          className={`chip ${same(t, value) ? "on" : ""}`}
          aria-pressed={same(t, value)}
          onClick={() => onChange(same(t, value) ? "" : t)}
        >
          <Tag size={12} aria-hidden /> {t}
        </button>
      ))}
    </div>
  );
}
