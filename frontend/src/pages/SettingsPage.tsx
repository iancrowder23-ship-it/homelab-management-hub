import type { ReactNode } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { ArrowLeftRight, Bell, DatabaseBackup, Palette, PlugZap, ScrollText, Server, UserRound, Users, Workflow } from "lucide-react";
import { canEdit, isAdmin } from "../lib/api";
import { useAuth } from "../auth";
import AppearanceSettings from "./settings/AppearanceSettings";
import AccountSettings from "./settings/AccountSettings";
import UsersSettings from "./settings/UsersSettings";
import ProxmoxSettings from "./settings/ProxmoxSettings";
import IntegrationsSettings from "./settings/IntegrationsSettings";
import NotificationSettings from "./settings/NotificationSettings";
import BackupSettings from "./settings/BackupSettings";
import ImportExportSettings from "./settings/ImportExportSettings";
import AuditSettings from "./settings/AuditSettings";
import AutomationSettings from "./settings/AutomationSettings";

interface Section { path: string; label: string; icon: ReactNode; element: ReactNode; admin?: boolean; editor?: boolean }

/** One entry per file in ./settings, in the order the list shows them. */
const SECTIONS: Section[] = [
  { path: "appearance", label: "Appearance", icon: <Palette />, element: <AppearanceSettings /> },
  { path: "account", label: "Account", icon: <UserRound />, element: <AccountSettings /> },
  { path: "users", label: "Users", icon: <Users />, element: <UsersSettings />, admin: true },
  { path: "proxmox", label: "Proxmox", icon: <Server />, element: <ProxmoxSettings />, admin: true },
  { path: "integrations", label: "Integrations", icon: <PlugZap />, element: <IntegrationsSettings />, admin: true },
  { path: "notifications", label: "Notifications", icon: <Bell />, element: <NotificationSettings />, admin: true },
  { path: "automations", label: "Automations", icon: <Workflow />, element: <AutomationSettings />, admin: true },
  { path: "import-export", label: "Import & export", icon: <ArrowLeftRight />, element: <ImportExportSettings />, editor: true },
  { path: "backup", label: "Backup", icon: <DatabaseBackup />, element: <BackupSettings />, admin: true },
  { path: "audit", label: "Audit log", icon: <ScrollText />, element: <AuditSettings />, admin: true },
];

/** Settings, laid out like macOS System Settings: a list of sections on the left. */
export default function SettingsPage() {
  const { user } = useAuth();
  const sections = SECTIONS.filter((s) => (!s.admin || isAdmin(user)) && (!s.editor || canEdit(user)));
  return (
    <div>
      <div className="page-head"><h1>Settings</h1></div>
      <div className="settings-layout">
        <nav className="settings-nav glass" aria-label="Settings sections">
          {sections.map((s) => (
            <NavLink key={s.path} to={s.path} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
              {s.icon}{s.label}
            </NavLink>
          ))}
        </nav>
        <div className="settings-body">
          <Routes>
            <Route index element={<Navigate to="appearance" replace />} />
            {sections.map((s) => <Route key={s.path} path={s.path} element={s.element} />)}
            <Route path="*" element={<Navigate to="appearance" replace />} />
          </Routes>
        </div>
      </div>
    </div>
  );
}
