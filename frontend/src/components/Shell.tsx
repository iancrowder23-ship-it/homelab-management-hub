import { useEffect, useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { Activity, LayoutGrid, LogOut, Search, Server, Settings } from "lucide-react";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import QuickSearch from "./QuickSearch";

export default function Shell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const { appearance } = useTheme();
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

  const link = (to: string, icon: ReactNode, label: string, end = false) => (
    <NavLink to={to} end={end} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
      {icon}
      {label}
    </NavLink>
  );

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
        {link("/", <LayoutGrid />, "Dashboard", true)}
        {link("/monitors", <Activity />, "Monitors")}
        <div className="section-label">Infrastructure</div>
        {link("/proxmox", <Server />, "Proxmox")}
        <div className="spacer" />
        {link("/settings", <Settings />, "Settings")}
        <div className="me">
          <span style={{ flex: 1 }}>{user?.display_name || user?.username} · {user?.role}</span>
          <button className="ghost icon" title="Sign out" onClick={logout}><LogOut /></button>
        </div>
      </aside>

      <main className="main">{children}</main>

      {/* Phone: only status + quick links. Full control stays desktop-first. */}
      <nav className="tabbar glass">
        <NavLink to="/" end className={({ isActive }) => (isActive ? "active" : "")}><LayoutGrid size={20} />Home</NavLink>
        <NavLink to="/monitors" className={({ isActive }) => (isActive ? "active" : "")}><Activity size={20} />Status</NavLink>
        <a href="#" onClick={(e) => { e.preventDefault(); setSearchOpen(true); }}><Search size={20} />Search</a>
      </nav>

      {searchOpen && <QuickSearch onClose={() => setSearchOpen(false)} />}
    </div>
  );
}
