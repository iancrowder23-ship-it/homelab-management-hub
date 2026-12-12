import { useEffect, useState, type ReactNode } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import {
  Activity,
  Cloud,
  FileText,
  Keyboard,
  KeyRound,
  LayoutGrid,
  LineChart,
  LogOut,
  Network,
  Search,
  Server,
  Settings,
  Cpu,
  PackageCheck,
} from "lucide-react";
import { api, canEdit, servicePath, type Monitor, type Service } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import { useServices } from "../lib/services";
import { useGrafana } from "../lib/grafana";
import { useCloudflare } from "../lib/cloudflare";
import { usePoll } from "../lib/hooks";
import { useShortcut } from "../lib/shortcuts";
import { useMedia } from "../lib/media";
import { setDownCount } from "../lib/title";
import { serviceStatus } from "./ServiceCard";
import { Dot, ServiceIcon } from "./common";
import QuickSearch from "./QuickSearch";
import { HubMaintenanceBanner } from "./HubMaintenance";
import ConnectionBanner from "./ConnectionBanner";
import ShortcutHelp from "./ShortcutHelp";
import { ContextMenuProvider, IconButton, Kbd, useContextMenu } from "../ui";
import { useHubMenuBuilder, useServiceMenu } from "./HubContextMenu";

export default function Shell({ children }: { children: ReactNode }) {
  const { prefs } = useAuth();
  const [search, setSearch] = useState<{ q: string } | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const build = useHubMenuBuilder({ openSearch: (q = "") => setSearch({ q }), openHelp: () => setHelpOpen(true) });
  return (
    <ContextMenuProvider enabled={prefs.context_menu !== false} build={build}>
      <ShellInner search={search} setSearch={setSearch} helpOpen={helpOpen} setHelpOpen={setHelpOpen}>
        {children}
      </ShellInner>
    </ContextMenuProvider>
  );
}

function ShellInner({
  children,
  search,
  setSearch,
  helpOpen,
  setHelpOpen,
}: {
  children: ReactNode;
  search: { q: string } | null;
  setSearch: (s: { q: string } | null | ((cur: { q: string } | null) => { q: string } | null)) => void;
  helpOpen: boolean;
  setHelpOpen: (v: boolean | ((cur: boolean) => boolean)) => void;
}) {
  const { user, logout, prefs } = useAuth();
  const menu = useContextMenu();
  const serviceMenu = useServiceMenu();
  const { appearance } = useTheme();
  const { data } = useServices();
  const { embed } = useGrafana();
  const cloudflare = useCloudflare();
  const nav = useNavigate();
  const setSearchOpen = (open: boolean | ((o: boolean) => boolean)) =>
    setSearch((cur) => ((typeof open === "function" ? open(!!cur) : open) ? (cur ?? { q: "" }) : null));
  // Tablets get an icon-only sidebar; the names move into tooltips.
  const compact = useMedia("(min-width: 761px) and (max-width: 1100px)");

  useShortcut("mod+k", () => setSearchOpen((o) => !o), { allowInInputs: true });
  useShortcut("/", () => setSearchOpen(true));
  useShortcut("?", () => setHelpOpen((o) => !o));
  useShortcut("g s", () => nav("/services"));
  useShortcut("g d", () => nav("/documents"));
  useShortcut("g t", () => nav("/status"));
  useShortcut("g p", () => nav("/proxmox"));
  useShortcut("g n", () => nav("/network"));
  useShortcut("g v", () => nav("/vault"), { enabled: canEdit(user) });
  useShortcut(",", () => nav("/settings"));

  // Down monitors: a count in the tab title and a red badge on the favicon.
  usePoll(async () => {
    const monitors = await api.get<Monitor[]>("/monitors");
    setDownCount(monitors.filter((m) => m.enabled && m.status === "down").length);
  }, 30000);
  useEffect(() => () => setDownCount(0), []);

  const link = (to: string, icon: ReactNode, label: string) => (
    <NavLink
      to={to}
      className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}
      aria-label={compact ? label : undefined}
      data-tip={compact ? label : undefined}
    >
      {icon}
      <span className="label">{label}</span>
    </NavLink>
  );

  // Pinned services, in the order the user pinned them; deleted services drop out.
  const byId = new Map((data?.services ?? []).map((s) => [s.id, s]));
  const pinned = (prefs.pinned ?? []).map((id) => byId.get(id)).filter((s): s is Service => !!s);

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar glass" aria-label="Main">
        <div className="brand">
          <img src="/favicon.svg" alt="" />
          <span className="label truncate">{appearance.title}</span>
        </div>
        <button
          className="ghost search-btn"
          onClick={() => setSearchOpen(true)}
          aria-label="Search"
          data-tip={compact ? "Search" : undefined}
        >
          <Search /> <span className="label">Search</span> <Kbd combo="mod+k" className="label push" />
        </button>
        <nav className="nav-list" aria-label="Sections">
          {link("/services", <LayoutGrid />, "Services")}
          {link("/documents", <FileText />, "Documents")}
          {canEdit(user) && link("/vault", <KeyRound />, "Passwords")}
          {link("/status", <Activity />, "Status")}
          {link("/proxmox", <Server />, "Proxmox")}
          {link("/network", <Network />, "Network")}
          {canEdit(user) && link("/updates", <PackageCheck />, "Updates")}
          {link("/hardware", <Cpu />, "Hardware")}
          {cloudflare.connected && link("/cloudflare", <Cloud />, "Cloudflare")}
          {embed.connected && link("/metrics", <LineChart />, "Metrics")}
        </nav>

        {pinned.length > 0 && (
          <>
            <div className="section-label label">Pinned</div>
            <div className="pinned">
              {pinned.map((s) => {
                const st = serviceStatus(s);
                return (
                  <NavLink
                    key={s.id}
                    to={servicePath(s.slug)}
                    className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}
                    aria-label={compact ? s.name : undefined}
                    data-tip={compact ? s.name : undefined}
                    onContextMenu={menu(serviceMenu(s))}
                  >
                    <ServiceIcon icon={s.icon} name={s.name} />
                    <span className="name label">{s.name}</span>
                    {st && <Dot status={st.status} title={st.title} />}
                  </NavLink>
                );
              })}
            </div>
          </>
        )}

        <div className="spacer" />
        {link("/settings", <Settings />, "Settings")}
        <div className="me">
          <span className="label grow truncate">
            {user?.display_name || user?.username} · {user?.role}
          </span>
          <IconButton label="Keyboard shortcuts" icon={<Keyboard />} className="ghost desktop-only" onClick={() => setHelpOpen(true)} />
          <IconButton label="Sign out" icon={<LogOut />} onClick={logout} />
        </div>
      </aside>

      <main className="main" id="main" tabIndex={-1}>
        <ConnectionBanner />
        <HubMaintenanceBanner />
        {children}
      </main>

      {/* Phone: only status + quick links. Full control stays desktop-first. */}
      <nav className="tabbar glass" aria-label="Main">
        <NavLink to="/services" className={({ isActive }) => (isActive ? "active" : "")}>
          <LayoutGrid size={20} />
          Services
        </NavLink>
        <NavLink to="/status" className={({ isActive }) => (isActive ? "active" : "")}>
          <Activity size={20} />
          Status
        </NavLink>
        <button type="button" onClick={() => setSearchOpen(true)}>
          <Search size={20} />
          Search
        </button>
      </nav>

      {search && <QuickSearch initialQuery={search.q} onClose={() => setSearch(null)} />}
      {helpOpen && <ShortcutHelp onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
