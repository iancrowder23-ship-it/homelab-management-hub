import { useState } from "react";
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
import { api, type Bookmark } from "../lib/api";
import { ServiceIcon, errMsg } from "./common";
import { Dialog, ConfirmDialog, useContextMenu } from "../ui";
import { useBookmarkMenu } from "./HubContextMenu";

/** Bookmarks grouped by category, in the order of each category's first bookmark. */
export function byCategory(items: Bookmark[]): [string, Bookmark[]][] {
  const cats = new Map<string, Bookmark[]>();
  for (const b of [...items].sort((a, b) => a.position - b.position || a.id - b.id)) {
    if (!cats.has(b.category)) cats.set(b.category, []);
    cats.get(b.category)!.push(b);
  }
  return [...cats.entries()];
}

/** The site's own favicon, loaded by the browser straight from the bookmarked site. */
function faviconUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.origin}/favicon.ico` : null;
  } catch {
    return null;
  }
}

function BookmarkIcon({ b }: { b: Bookmark }) {
  const [failed, setFailed] = useState(false);
  if (b.icon) return <ServiceIcon icon={b.icon} name={b.name} />;
  const favicon = b.abbr ? null : faviconUrl(b.url);
  if (favicon && !failed)
    return (
      <div className="svc-icon favicon">
        <img src={favicon} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      </div>
    );
  return <div className="svc-icon letter">{(b.abbr || b.name.slice(0, 2)).toUpperCase()}</div>;
}

/**
 * The Bookmarks section under the services: quick links that aren't services. While editing,
 * each bookmark gets edit and move buttons and each category an add button.
 */
export function BookmarkSection({ bookmarks, editing, onChanged }: { bookmarks: Bookmark[]; editing: boolean; onChanged: () => void }) {
  const [modal, setModal] = useState<{ bookmark?: Bookmark; category?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cats = byCategory(bookmarks);
  const menu = useContextMenu();
  const bookmarkMenu = useBookmarkMenu();
  if (!cats.length && !editing) return null;

  const move = async (b: Bookmark, dir: -1 | 1) => {
    const flat = cats.flatMap(([, items]) => items);
    const inCat = cats.find(([c]) => c === b.category)![1];
    const i = inCat.indexOf(b);
    const other = inCat[i + dir];
    if (!other) return;
    const ids = flat.map((x) => x.id);
    const a = ids.indexOf(b.id),
      o = ids.indexOf(other.id);
    [ids[a], ids[o]] = [ids[o], ids[a]];
    try {
      await api.put("/bookmarks/order", { ids });
      setError(null);
      onChanged();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <section className="group bookmarks">
      <div className="group-head">
        <h2>Bookmarks</h2>
        <span className="count">{bookmarks.length}</span>
        <div className="grow" />
        {editing && (
          <button className="ghost icon" aria-label="Add bookmark" data-tip="Add bookmark" onClick={() => setModal({})}>
            <Plus />
          </button>
        )}
      </div>
      {error && <div className="error-text">{error}</div>}
      {editing && !cats.length && (
        <div className="glass panel subtle">No bookmarks yet. Add links that aren't services, like docs or your router.</div>
      )}
      <div className="bookmark-cats">
        {cats.map(([cat, items]) => (
          <div key={cat} className="glass bookmark-cat">
            <div className="bookmark-cat-head">
              <h3>{cat}</h3>
              {editing && (
                <button
                  className="ghost icon"
                  aria-label={`Add to ${cat}`}
                  data-tip={`Add to ${cat}`}
                  onClick={() => setModal({ category: cat })}
                >
                  <Plus />
                </button>
              )}
            </div>
            <ul>
              {items.map((b, i) => (
                <li key={b.id} onContextMenu={menu(bookmarkMenu(b, () => setModal({ bookmark: b }), onChanged))}>
                  <a href={b.url} target="_blank" rel="noopener noreferrer" title={b.description ?? b.url}>
                    <BookmarkIcon b={b} />
                    <span className="bookmark-text">
                      <span>{b.name}</span>
                      {b.description && <span className="faint">{b.description}</span>}
                    </span>
                  </a>
                  {editing && (
                    <span className="bookmark-tools">
                      <button className="ghost icon" aria-label="Move up" data-tip="Move up" disabled={i === 0} onClick={() => move(b, -1)}>
                        <ArrowUp />
                      </button>
                      <button
                        className="ghost icon"
                        aria-label="Move down"
                        data-tip="Move down"
                        disabled={i === items.length - 1}
                        onClick={() => move(b, 1)}
                      >
                        <ArrowDown />
                      </button>
                      <button
                        className="ghost icon"
                        aria-label="Edit bookmark"
                        data-tip="Edit bookmark"
                        onClick={() => setModal({ bookmark: b })}
                      >
                        <Pencil />
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {modal && (
        <BookmarkEditor
          bookmark={modal.bookmark}
          category={modal.category}
          categories={cats.map(([c]) => c)}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

export function BookmarkEditor({
  bookmark,
  category,
  categories,
  onClose,
  onSaved,
}: {
  bookmark?: Bookmark;
  category?: string;
  categories: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState({
    category: bookmark?.category ?? category ?? categories[0] ?? "Bookmarks",
    name: bookmark?.name ?? "",
    url: bookmark?.url ?? "",
    icon: bookmark?.icon ?? "",
    abbr: bookmark?.abbr ?? "",
    description: bookmark?.description ?? "",
  });
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const valid = form.name.trim() && form.category.trim() && /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/.test(form.url.trim());

  const save = async () => {
    setError(null);
    const body = {
      category: form.category.trim(),
      name: form.name.trim(),
      url: form.url.trim(),
      icon: form.icon.trim() || null,
      abbr: form.abbr.trim() || null,
      description: form.description.trim() || null,
    };
    try {
      if (bookmark) await api.put(`/bookmarks/${bookmark.id}`, body);
      else await api.post("/bookmarks", body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title={bookmark ? `Edit ${bookmark.name}` : "Add bookmark"} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save();
        }}
      >
        <div className="form-grid">
          <label className="field">
            Name
            <input value={form.name} onChange={(e) => set("name", e.target.value)} autoFocus maxLength={128} />
          </label>
          <label className="field">
            Category
            <input value={form.category} onChange={(e) => set("category", e.target.value)} list="bookmark-categories" maxLength={128} />
            <datalist id="bookmark-categories">
              {categories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </label>
          <label className="field full">
            URL
            <input value={form.url} onChange={(e) => set("url", e.target.value)} placeholder="https://…" maxLength={1024} />
          </label>
          <label className="field">
            Icon
            <input value={form.icon} onChange={(e) => set("icon", e.target.value)} placeholder="github — or an image URL (optional)" />
          </label>
          <label className="field">
            Abbreviation
            <input value={form.abbr} onChange={(e) => set("abbr", e.target.value)} maxLength={4} placeholder="Shown without an icon" />
          </label>
          <label className="field full">
            Description
            <input value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="Optional" />
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          {bookmark && (
            <button type="button" className="danger" onClick={() => setDeleting(true)}>
              <Trash2 /> Delete
            </button>
          )}
          <div className="grow" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!valid}>
            Save
          </button>
        </div>
      </form>
      {deleting && bookmark && (
        <ConfirmDialog
          title={`Delete "${bookmark.name}"?`}
          confirmLabel="Delete bookmark"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api.del(`/bookmarks/${bookmark.id}`);
            setDeleting(false);
            onSaved();
          }}
        >
          Only the bookmark is removed.
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
