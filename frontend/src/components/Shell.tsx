import { useEffect, useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { Activity, KeyRound, LayoutGrid, LineChart, LogOut, Network, Search, Server, Settings } from "lucide-react";
import { canEdit, servicePath, type Service } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import { useServices } from "../lib/services";
import { useGrafana } from "../lib/grafana";
import { serviceStatus } from "./ServiceCard";
import { Dot, ServiceIcon } from "./common";
import QuickSearch from "./QuickSearch";
import { HubMaintenanceBanner } from "./HubMaintenance";

export default function Shell({ children }: { children: ReactNode }) {
  const { user, logout, prefs } = useAuth();
  const { appearance } = useTheme();
  const { data } = useServices();
  const { embed } = useGrafana();
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((o) => !o);
      } else if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement).tagName)) {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const link = (to: string, icon: ReactNode, label: string) => (
    <NavLink to={to} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
      {icon}
      {label}
    </NavLink>
  );

  // Pinned services, in the order the user pinned them; deleted services drop out.
  const byId = new Map((data?.services ?? []).map((s) => [s.id, s]));
  const pinned = (prefs.pinned ?? []).map((id) => byId.get(id)).filter((s): s is Service => !!s);

  return (
    <div className="shell">
      <aside className="sidebar glass">
        <div className="brand">
          <img src="/favicon.svg" alt="" />
          {appearance.title}
        </div>
        <button className="ghost" style={{ justifyContent: "flex-start", marginBottom: 6 }} onClick={() => setSearchOpen(true)}>
          <Search /> Search <span className="kbd" style={{ marginLeft: "auto" }}>⌘K</span>
        </button>
        {link("/services", <LayoutGrid />, "Services")}
        {link("/status", <Activity />, "Status")}
        {canEdit(user) && link("/vault", <KeyRound />, "Vault")}
        {link("/proxmox", <Server />, "Proxmox")}
        {link("/network", <Network />, "Network")}
        {embed.connected && link("/metrics", <LineChart />, "Metrics")}

        {pinned.length > 0 && (
          <>
            <div className="section-label">Pinned</div>
            <div className="pinned">
              {pinned.map((s) => {
                const st = serviceStatus(s);
                return (
                  <NavLink key={s.id} to={servicePath(s.slug)} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
                    <ServiceIcon icon={s.icon} name={s.name} />
                    <span className="name">{s.name}</span>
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
          <span style={{ flex: 1 }}>{user?.display_name || user?.username} · {user?.role}</span>
          <button className="ghost icon" title="Sign out" onClick={logout}><LogOut /></button>
        </div>
      </aside>

      <main className="main"><HubMaintenanceBanner />{children}</main>

      {/* Phone: only status + quick links. Full control stays desktop-first. */}
      <nav className="tabbar glass">
        <NavLink to="/services" className={({ isActive }) => (isActive ? "active" : "")}><LayoutGrid size={20} />Services</NavLink>
        <NavLink to="/status" className={({ isActive }) => (isActive ? "active" : "")}><Activity size={20} />Status</NavLink>
        <a href="#" onClick={(e) => { e.preventDefault(); setSearchOpen(true); }}><Search size={20} />Search</a>
      </nav>

      {searchOpen && <QuickSearch onClose={() => setSearchOpen(false)} />}
    </div>
  );
}
