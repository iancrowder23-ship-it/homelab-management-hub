import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, Bookmark, FileText, KeyRound, LayoutGrid, Server, Settings, Zap } from "lucide-react";
import { api, canEdit, servicePath, type Monitor, type PveConnectionResources, type SearchHit } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import {
  guestActions,
  guestUrl,
  monitorActions,
  parseVerb,
  serviceActions,
  vaultActions,
  type GuestRef,
  type PaletteAction,
} from "../lib/searchActions";
import { ServiceIcon, errMsg } from "./common";

interface Item {
  kind: SearchHit["kind"] | "page" | "action";
  title: string;
  subtitle?: string | null;
  icon?: ReactNode;
  /** Where the result lives, shown on the right, e.g. "Sonarr › Docs" or "Proxmox". */
  where: string;
  url?: string | null;
  go?: string;
  action?: PaletteAction;
}

const PAGES = [
  { title: "Services", path: "/services", icon: <LayoutGrid size={18} /> },
  { title: "Documents", path: "/documents", icon: <FileText size={18} /> },
  { title: "Passwords", path: "/vault", icon: <KeyRound size={18} />, editor: true },
  { title: "Status", path: "/status", icon: <Activity size={18} /> },
  { title: "Proxmox", path: "/proxmox", icon: <Server size={18} /> },
  { title: "Settings", path: "/settings", icon: <Settings size={18} /> },
];

const MAX_ACTIONS = 8;

/**
 * Search (Cmd/Ctrl K): search services, docs, vault items and guests, and run actions on them. Typing a verb
 * first ("restart plex", "run nas", "copy wifi", "maintenance sonarr") lists only those
 * actions; otherwise actions for whatever matches follow the results. Actions that change
 * something irreversible ask for a second Enter.
 */
export default function QuickSearch({ onClose, initialQuery = "" }: { onClose: () => void; initialQuery?: string }) {
  const nav = useNavigate();
  const { user } = useAuth();
  const { data, reload } = useServices();
  const [q, setQ] = useState(initialQuery);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [guests, setGuests] = useState<GuestRef[]>([]);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [sel, setSel] = useState(0);
  const [armed, setArmed] = useState<number | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const editor = canEdit(user);

  useEffect(() => {
    inputRef.current?.focus();
    // Guests and monitors are searched client-side from one fetch each.
    api
      .get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) =>
        setGuests(
          r.connections.flatMap((c) =>
            c.guests
              .filter((g) => g.vmid != null && !g.template)
              .map((g) => ({
                connId: c.id,
                node: g.node!,
                kind: g.type as "lxc" | "qemu",
                vmid: g.vmid!,
                name: g.name ?? `${g.vmid}`,
                status: g.status ?? "unknown",
              })),
          ),
        ),
      )
      .catch(() => {});
    if (editor)
      api
        .get<Monitor[]>("/monitors")
        .then(setMonitors)
        .catch(() => {});
  }, [editor]);

  const { verb, rest } = parseVerb(q);
  const search = verb ? rest : q.trim();
  useEffect(() => {
    if (!search) return setHits([]);
    const t = setTimeout(
      () =>
        api
          .get<SearchHit[]>(`/search?q=${encodeURIComponent(search)}`)
          .then(setHits)
          .catch(() => {}),
      120,
    );
    return () => clearTimeout(t);
  }, [search]);

  const items: Item[] = useMemo(() => {
    const needle = search.toLowerCase();
    const has = (text: string) => !needle || text.toLowerCase().includes(needle);
    const services = data?.services ?? [];
    // A guest opens its linked service's site when it has one, otherwise its guest page.
    const linked = (g: GuestRef) => services.find((s) => s.proxmox?.connection_id === g.connId && s.proxmox.vmid === g.vmid);
    const matchedGuests = needle ? guests.filter((g) => has(`${g.name} ${g.vmid} ${g.node}`)) : [];
    const matchedServices = needle ? services.filter((s) => has(`${s.name} ${s.host ?? ""} ${s.ip ?? ""}`)) : [];
    const matchedMonitors = needle ? monitors.filter((m) => has(m.name)) : [];

    const actions: PaletteAction[] = [
      ...matchedGuests.flatMap((g) => guestActions(g, user)),
      ...matchedServices.flatMap((s) => serviceActions(s, user)),
      ...matchedMonitors.flatMap((m) => monitorActions(m, user, services.find((s) => s.id === m.service_id)?.name)),
      ...hits.filter((h) => h.kind === "vault").flatMap((h) => vaultActions(h, user)),
    ].filter((a) => !verb || a.verb === verb);
    const actionItems: Item[] = actions.slice(0, verb ? 30 : MAX_ACTIONS).map((a) => ({
      kind: "action",
      title: a.title,
      subtitle: a.subtitle,
      action: a,
      where: "Action",
      icon: <Zap size={18} />,
    }));
    if (verb) return actionItems;

    const res: Item[] = hits.map((h) => {
      if (h.kind === "bookmark") return { ...h, where: `Bookmarks › ${h.category ?? ""}` };
      const name = h.kind === "service" ? h.title : (h.subtitle ?? "").split(" · ")[0];
      return {
        ...h,
        where: h.kind === "doc" ? (h.slug ? `${name} › Docs` : "Documents") : h.kind === "vault" ? `${name} › Vault` : "Services",
        go:
          h.kind === "doc"
            ? h.slug
              ? `${servicePath(h.slug, "docs")}?doc=${h.doc_id}`
              : `/documents?doc=${h.doc_id}`
            : h.kind === "vault"
              ? h.slug
                ? servicePath(h.slug, "vault")
                : "/vault"
              : servicePath(h.slug!),
      };
    });
    const g: Item[] = matchedGuests.slice(0, 8).map((x) => {
      const svc = linked(x);
      return {
        kind: "guest",
        title: x.name,
        subtitle: `${x.kind} ${x.vmid} · ${x.node} · ${x.status}`,
        where: svc ? `${svc.name} › Guest` : "Proxmox",
        go: svc ? servicePath(svc.slug, "infrastructure") : guestUrl(x),
      };
    });
    const pages: Item[] = PAGES.filter((p) => (!p.editor || editor) && has(p.title)).map((p) => ({
      kind: "page",
      title: p.title,
      go: p.path,
      icon: p.icon,
      where: "Page",
    }));
    return [...res, ...g, ...actionItems, ...pages];
  }, [hits, guests, monitors, search, verb, data, user, editor]);

  useEffect(() => {
    setSel(0);
    setArmed(null);
  }, [items.length, q]);

  const activate = async (i: number) => {
    const it = items[i];
    if (!it || busy) return;
    const a = it.action;
    if (!a) {
      if (it.go) {
        nav(it.go);
        onClose();
      } else if (it.kind === "bookmark" && it.url) {
        window.open(it.url, "_blank", "noopener");
        onClose();
      }
      return;
    }
    if (a.to) {
      nav(a.to);
      onClose();
      return;
    }
    if (a.confirm && armed !== i) {
      setArmed(i);
      return;
    }
    setArmed(null);
    setBusy(true);
    setResult(null);
    try {
      const text = await a.run!();
      setResult({ ok: true, text });
      reload().catch(() => {});
    } catch (e) {
      setResult({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => Math.min(s + 1, items.length - 1));
      setArmed(null);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(s - 1, 0));
      setArmed(null);
    } else if (e.key === "Enter") {
      const it = items[sel];
      if (!it) return;
      // Cmd/Ctrl+Enter on a service opens its URL directly.
      if ((e.metaKey || e.ctrlKey) && it.url) {
        window.open(it.url, "_blank", "noopener");
        onClose();
      } else activate(sel);
    } else if (e.key === "Escape") {
      if (armed !== null) setArmed(null);
      else onClose();
    }
  };

  const icon = (it: Item) =>
    it.icon ? (
      it.icon
    ) : it.kind === "doc" ? (
      <FileText size={18} />
    ) : it.kind === "vault" ? (
      <KeyRound size={18} />
    ) : it.kind === "guest" ? (
      <Server size={18} />
    ) : it.kind === "bookmark" && !(it as SearchHit).icon ? (
      <Bookmark size={18} />
    ) : (
      <ServiceIcon icon={(it as SearchHit).icon} name={it.title} />
    );

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette glass">
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setResult(null);
          }}
          onKeyDown={onKey}
          placeholder={editor ? "Search, or type an action: restart plex, run nas, copy wifi…" : "Search services, docs, guests…"}
        />
        <ul>
          {items.map((it, i) => (
            <li
              key={`${it.kind}-${it.title}-${i}`}
              className={`${i === sel ? "on" : ""} ${armed === i ? "armed" : ""}`}
              onMouseEnter={() => setSel(i)}
              onClick={() => activate(i)}
            >
              {icon(it)}
              <div className="min-w-0">
                <div>{armed === i ? `Press Enter again to ${it.action?.confirm}` : it.title}</div>
                {it.subtitle && <div className="faint fs-sm">{it.subtitle}</div>}
              </div>
              <span className="kind faint">{it.where}</span>
            </li>
          ))}
          {items.length === 0 && (
            <li className="faint">{verb ? `Nothing to ${verb}${rest ? ` matching “${rest}”` : ""}` : "No results"}</li>
          )}
        </ul>
        {(result || busy) && (
          <div className={`palette-result ${result && !result.ok ? "error-text" : "subtle"}`}>{busy ? "Working…" : result?.text}</div>
        )}
      </div>
    </div>
  );
}
