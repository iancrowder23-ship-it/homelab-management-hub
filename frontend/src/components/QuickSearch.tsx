import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, FileText, KeyRound, LayoutGrid, Server, Settings } from "lucide-react";
import { api, canEdit, servicePath, type PveConnectionResources, type SearchHit } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { ServiceIcon } from "./common";

interface Item extends SearchHit {
  action: () => void;
  /** Where the result lives, shown on the right, e.g. "Sonarr › Docs" or "Proxmox". */
  where: string;
  pageIcon?: ReactNode;
}

interface GuestHit extends SearchHit {
  connId: number;
  vmid: number;
}

const PAGES = [
  { title: "Services", path: "/services", icon: <LayoutGrid size={18} /> },
  { title: "Status", path: "/status", icon: <Activity size={18} /> },
  { title: "Vault", path: "/vault", icon: <KeyRound size={18} />, editor: true },
  { title: "Proxmox", path: "/proxmox", icon: <Server size={18} /> },
  { title: "Settings", path: "/settings", icon: <Settings size={18} /> },
];

export default function QuickSearch({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const { user } = useAuth();
  const { data } = useServices();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [guests, setGuests] = useState<GuestHit[]>([]);
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    // Guests are searched client-side from one inventory fetch.
    api.get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) =>
        setGuests(
          r.connections.flatMap((c) =>
            c.guests.filter((g) => g.vmid != null).map((g) => ({
              kind: "guest" as const, title: g.name ?? `${g.vmid}`, subtitle: `${g.type} ${g.vmid} · ${g.node} · ${g.status}`,
              connId: c.id, vmid: g.vmid!,
            })),
          ),
        ),
      )
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!q.trim()) return setHits([]);
    const t = setTimeout(() => api.get<SearchHit[]>(`/search?q=${encodeURIComponent(q)}`).then(setHits).catch(() => {}), 120);
    return () => clearTimeout(t);
  }, [q]);

  const items: Item[] = useMemo(() => {
    const go = (path: string) => () => { nav(path); onClose(); };
    const needle = q.toLowerCase();
    const pages: Item[] = PAGES.filter((p) => (!p.editor || canEdit(user)) && (!needle || p.title.toLowerCase().includes(needle))).map((p) => ({
      kind: "service" as const, title: p.title, subtitle: null, action: go(p.path), pageIcon: p.icon, where: "Page",
    }));
    const res: Item[] = hits.map((h) => {
      const name = h.kind === "service" ? h.title : (h.subtitle ?? "").split(" · ")[0];
      return {
        ...h,
        where: h.kind === "doc" ? `${name} › Docs` : h.kind === "vault" ? `${name} › Vault` : "Services",
        action:
          h.kind === "doc" ? go(`${servicePath(h.slug!, "docs")}?doc=${h.doc_id}`)
          : h.kind === "vault" ? go(servicePath(h.slug!, "vault"))
          : go(servicePath(h.slug!)),
      };
    });
    // A guest opens its linked service's site when it has one, otherwise the Proxmox page focused on it.
    const linked = (g: GuestHit) =>
      data?.services.find((s) => s.proxmox?.connection_id === g.connId && s.proxmox.vmid === g.vmid);
    const g: Item[] = needle
      ? guests.filter((x) => `${x.title} ${x.subtitle}`.toLowerCase().includes(needle)).slice(0, 8).map((x) => {
          const svc = linked(x);
          return {
            ...x,
            where: svc ? `${svc.name} › Guest` : "Proxmox",
            action: go(svc ? servicePath(svc.slug) : `/proxmox?vmid=${x.connId}:${x.vmid}`),
          };
        })
      : [];
    return [...res, ...g, ...pages];
  }, [hits, guests, q, nav, onClose, data, user]);

  useEffect(() => setSel(0), [items.length]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(s + 1, items.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    else if (e.key === "Enter") {
      const it = items[sel];
      if (!it) return;
      // Cmd/Ctrl+Enter on a service opens its URL directly.
      if ((e.metaKey || e.ctrlKey) && it.url) { window.open(it.url, "_blank", "noopener"); onClose(); }
      else it.action();
    } else if (e.key === "Escape") onClose();
  };

  const icon = (it: Item) =>
    it.pageIcon ? it.pageIcon
    : it.kind === "doc" ? <FileText size={18} />
    : it.kind === "vault" ? <KeyRound size={18} />
    : it.kind === "guest" ? <Server size={18} />
    : <ServiceIcon icon={it.icon} name={it.title} />;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette glass">
        <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey}
          placeholder="Search services, docs, vault, guests…" />
        <ul>
          {items.map((it, i) => (
            <li key={`${it.kind}-${it.title}-${i}`} className={i === sel ? "on" : ""} onMouseEnter={() => setSel(i)} onClick={it.action}>
              {icon(it)}
              <div style={{ minWidth: 0 }}>
                <div>{it.title}</div>
                {it.subtitle && <div className="faint" style={{ fontSize: 12 }}>{it.subtitle}</div>}
              </div>
              <span className="kind faint">{it.where}</span>
            </li>
          ))}
          {items.length === 0 && <li className="faint">No results</li>}
        </ul>
      </div>
    </div>
  );
}
