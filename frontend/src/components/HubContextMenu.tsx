// What the right-click menu offers: actions for services, guests and bookmarks, plus the
// general menu (navigation, search, background, panels) on empty space. Every action calls the
// same API as its button, so the server still checks the role; the menu only offers what the
// user's role allows.
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import {
  Activity,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Copy,
  ExternalLink,
  EyeOff,
  Image as ImageIcon,
  Keyboard,
  KeyRound,
  LayoutGrid,
  LineChart,
  Link2,
  MonitorPlay,
  Network,
  Palette,
  Pencil,
  Power,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shuffle,
  SquareStack,
  Star,
  Trash2,
  Users,
} from "lucide-react";
import { api, canEdit, isAdmin, servicePath, type Bookmark, type Service } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import { useGrafana } from "../lib/grafana";
import { PRESETS, useBackgrounds, withDefaults } from "../lib/background";
import { guestActions, guestUrl, serviceActions, type GuestRef, type PaletteAction } from "../lib/searchActions";
import { copyText } from "./VaultPanel";
import { ServiceIcon } from "./common";
import { useEffectiveBackground } from "./Wallpaper";
import { Kbd, useConfirm, useToast, type CtxBuilder, type CtxItem, type CtxSection } from "../ui";

const short = (s: string, n = 28) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Runs a palette action from the menu: asks first when it's risky, then reports the result. */
function useRunAction() {
  const nav = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  return useCallback(
    async (a: PaletteAction) => {
      if (a.confirm) {
        const ok = await confirm({
          title: `${a.confirm[0].toUpperCase()}${a.confirm.slice(1)}?`,
          message: a.subtitle,
          confirmLabel: a.title.split(" ")[0],
          danger: a.verb === "stop" || a.verb === "shutdown",
        });
        if (!ok) return;
      }
      if (a.to) return nav(a.to);
      try {
        if (a.run) toast.success(await a.run());
      } catch (e) {
        toast.error(e);
      }
    },
    [nav, toast, confirm],
  );
}

function useCopy() {
  const toast = useToast();
  return useCallback(
    (text: string, what: string) =>
      copyText(text)
        .then(() => toast.success(`${what} copied`))
        .catch(toast.error),
    [toast],
  );
}

const VERB_ICON: Partial<Record<PaletteAction["verb"], React.ReactNode>> = {
  check: <Activity />,
  wake: <Power />,
  maintenance: <SquareStack />,
  start: <Power />,
  shutdown: <Power />,
  reboot: <RefreshCw />,
  stop: <Power />,
  console: <MonitorPlay />,
};

/** Menu for a service card, list row or pinned sidebar link. */
export function useServiceMenu() {
  const nav = useNavigate();
  const { user, prefs, savePrefs } = useAuth();
  const toast = useToast();
  const run = useRunAction();
  const copy = useCopy();
  return useCallback(
    (s: Service): CtxSection[] => {
      const pinned = (prefs.pinned ?? []).includes(s.id);
      const hidden = (prefs.hidden_services ?? []).includes(s.id);
      const actions = serviceActions(s, user);
      const host = s.host || s.ip;
      return [
        {
          title: (
            <span className="row gap-6">
              <ServiceIcon icon={s.icon} name={s.name} /> {s.name}
            </span>
          ),
          items: [
            s.url && {
              label: "Open app",
              icon: <ArrowUpRight />,
              onSelect: () => window.open(s.url!, "_blank", "noopener,noreferrer"),
            },
            { label: "Open site page", icon: <AppWindow />, onSelect: () => nav(servicePath(s.slug)) },
            { label: "Docs", icon: <BookOpen />, onSelect: () => nav(servicePath(s.slug, "docs")) },
            canEdit(user) && { label: "Vault", icon: <KeyRound />, onSelect: () => nav(servicePath(s.slug, "vault")) },
          ],
        },
        {
          items: [
            {
              label: "Copy",
              icon: <Copy />,
              submenu: [
                s.url && { label: "App URL", hint: short(s.url.replace(/^https?:\/\//, ""), 22), onSelect: () => copy(s.url!, "URL") },
                s.ip && { label: "IP address", hint: s.ip, onSelect: () => copy(s.ip!, "IP address") },
                s.host && s.host !== s.ip && { label: "Host name", hint: short(s.host, 22), onSelect: () => copy(s.host!, "Host name") },
                s.mac && { label: "MAC address", hint: s.mac, onSelect: () => copy(s.mac!, "MAC address") },
                { label: "Link to this site page", onSelect: () => copy(location.origin + servicePath(s.slug), "Link") },
                host && { label: "SSH command", hint: short(`ssh ${host}`, 22), onSelect: () => copy(`ssh ${host}`, "SSH command") },
              ],
            },
            {
              label: pinned ? "Unpin from sidebar" : "Pin to sidebar",
              icon: <Star />,
              onSelect: () =>
                savePrefs({ pinned: pinned ? (prefs.pinned ?? []).filter((id) => id !== s.id) : [...(prefs.pinned ?? []), s.id] }).catch(
                  toast.error,
                ),
            },
            {
              label: hidden ? "Show on my dashboard" : "Hide from my dashboard",
              icon: <EyeOff />,
              onSelect: () =>
                savePrefs({
                  hidden_services: hidden
                    ? (prefs.hidden_services ?? []).filter((id) => id !== s.id)
                    : [...(prefs.hidden_services ?? []), s.id],
                })
                  .then(() => !hidden && toast.success(`${s.name} is hidden for you. Customize my view brings it back.`))
                  .catch(toast.error),
            },
          ],
        },
        {
          items: [
            ...actions.map((a): CtxItem => ({
              label: a.title.replace(` of ${s.name}`, "").replace(` on ${s.name}`, "").replace(` ${s.name}`, ""),
              icon: VERB_ICON[a.verb],
              onSelect: () => run(a),
            })),
            canEdit(user) && {
              label: "Edit settings…",
              icon: <Pencil />,
              hint: <Kbd combo="e" />,
              onSelect: () => nav(servicePath(s.slug, "settings")),
            },
          ],
        },
      ];
    },
    [nav, user, prefs, savePrefs, toast, run, copy],
  );
}

/** Menu for a Proxmox guest row. */
export function useGuestMenu() {
  const nav = useNavigate();
  const { user } = useAuth();
  const run = useRunAction();
  const copy = useCopy();
  return useCallback(
    (g: GuestRef, after?: () => void, ip?: string | null): CtxSection[] => [
      {
        title: `${g.name} · ${g.kind === "lxc" ? "CT" : "VM"} ${g.vmid}`,
        items: [
          { label: "Open guest page", icon: <Server />, onSelect: () => nav(guestUrl(g)) },
          ...guestActions(g, user).map((a): CtxItem => ({
            label: a.title.replace(` ${g.name}`, "").replace(" on", ""),
            icon: VERB_ICON[a.verb],
            danger: a.verb === "stop",
            onSelect: () => run(a).then(() => after && setTimeout(after, 1500)),
          })),
        ],
      },
      {
        items: [
          { label: "Copy VMID", icon: <Copy />, hint: String(g.vmid), onSelect: () => copy(String(g.vmid), "VMID") },
          ip && { label: "Copy IP address", icon: <Copy />, hint: ip, onSelect: () => copy(ip, "IP address") },
          { label: "Copy link", icon: <Link2 />, onSelect: () => copy(location.origin + guestUrl(g), "Link") },
        ],
      },
    ],
    [nav, user, run, copy],
  );
}

/** Menu for a bookmark. `onEdit`/`onDelete` are offered to editors. */
export function useBookmarkMenu() {
  const { user } = useAuth();
  const copy = useCopy();
  const toast = useToast();
  const confirm = useConfirm();
  return useCallback(
    (b: Bookmark, onEdit: () => void, onChanged: () => void): CtxSection[] => {
      const sections: (CtxSection | false)[] = [
        {
          title: b.name,
          items: [
            { label: "Open", icon: <ExternalLink />, onSelect: () => window.open(b.url, "_blank", "noopener,noreferrer") },
            { label: "Copy link", icon: <Copy />, onSelect: () => copy(b.url, "Link") },
          ],
        },
        canEdit(user) && {
          items: [
            { label: "Edit bookmark…", icon: <Pencil />, onSelect: onEdit },
            {
              label: "Delete bookmark",
              icon: <Trash2 />,
              danger: true,
              onSelect: async () => {
                if (!(await confirm({ title: `Delete “${b.name}”?`, confirmLabel: "Delete", danger: true }))) return;
                try {
                  await api.del(`/bookmarks/${b.id}`);
                  onChanged();
                } catch (e) {
                  toast.error(e);
                }
              },
            },
          ],
        },
      ];
      return sections.filter((x): x is CtxSection => !!x);
    },
    [user, copy, toast, confirm],
  );
}

/** Links, selected text and, on empty space, the general menu. */
export function useHubMenuBuilder({ openSearch, openHelp }: { openSearch: (q?: string) => void; openHelp: () => void }): CtxBuilder {
  const nav = useNavigate();
  const { user, prefs, savePrefs } = useAuth();
  const { appearance, reload } = useTheme();
  const { embed } = useGrafana();
  const toast = useToast();
  const copy = useCopy();
  const bg = useEffectiveBackground();
  const library = useBackgrounds(!!user);

  const shuffleBackground = () => {
    const options = [...PRESETS, ...(library ?? []).map((b) => `bg:${b.id}`)];
    const i = options.indexOf(bg.src);
    const next = options[(i + 1) % options.length];
    const entry = library?.find((b) => `bg:${b.id}` === next);
    const style = withDefaults(prefs.background ?? appearance.background);
    const focus = entry?.meta.focus;
    savePrefs({ background: { ...style, ...(focus ? { x: focus[0], y: focus[1], zoom: 1 } : {}), source: next, source_dark: null } })
      .then(() => toast(`Background: ${entry?.name ?? next[0].toUpperCase() + next.slice(1)}`))
      .catch(toast.error);
  };

  const setHubTheme = (theme: "auto" | "light" | "dark") => api.put("/settings/appearance", { theme }).then(reload).catch(toast.error);

  return ({ selection, link, hasTarget }) => {
    const out: CtxSection[] = [];
    if (selection) {
      out.push({
        items: [
          { label: "Copy", icon: <Copy />, hint: <Kbd combo="mod+c" />, onSelect: () => copy(selection, "Text") },
          { label: `Search the hub for “${short(selection, 20)}”`, icon: <Search />, onSelect: () => openSearch(selection.slice(0, 200)) },
        ],
      });
    }
    if (link && !hasTarget) {
      const href = link.href;
      const inside = link.origin === location.origin;
      out.push({
        items: [
          { label: "Open link in new tab", icon: <ExternalLink />, onSelect: () => window.open(href, "_blank", "noopener,noreferrer") },
          { label: "Copy link address", icon: <Link2 />, onSelect: () => copy(href, "Link") },
          inside && { label: "Open link here", icon: <ArrowRight />, onSelect: () => nav(link.pathname + link.search + link.hash) },
        ],
      });
    }
    if (hasTarget || selection || link) return out;

    out.push(
      {
        items: [
          { label: "Back", icon: <ArrowLeft />, disabled: history.length <= 1, onSelect: () => history.back() },
          { label: "Forward", icon: <ArrowRight />, onSelect: () => history.forward() },
          { label: "Reload", icon: <RefreshCw />, onSelect: () => location.reload() },
        ],
      },
      {
        items: [
          { label: "Search…", icon: <Search />, hint: <Kbd combo="mod+k" />, onSelect: () => openSearch() },
          {
            label: "Go to",
            icon: <ArrowUpRight />,
            submenu: [
              { label: "Services", icon: <LayoutGrid />, hint: <Kbd combo="g s" />, onSelect: () => nav("/services") },
              { label: "Status", icon: <Activity />, hint: <Kbd combo="g t" />, onSelect: () => nav("/status") },
              canEdit(user) && { label: "Vault", icon: <KeyRound />, hint: <Kbd combo="g v" />, onSelect: () => nav("/vault") },
              { label: "Proxmox", icon: <Server />, hint: <Kbd combo="g p" />, onSelect: () => nav("/proxmox") },
              { label: "Network", icon: <Network />, hint: <Kbd combo="g n" />, onSelect: () => nav("/network") },
              embed.connected && { label: "Metrics", icon: <LineChart />, onSelect: () => nav("/metrics") },
              { label: "Status board", icon: <MonitorPlay />, onSelect: () => nav("/board") },
              { label: "Settings", icon: <Settings />, hint: <Kbd combo="," />, onSelect: () => nav("/settings") },
            ],
          },
        ],
      },
      {
        items: [
          {
            label: "Background",
            icon: <ImageIcon />,
            submenu: [
              { label: "Change background…", icon: <Palette />, onSelect: () => nav("/settings/appearance") },
              { label: "Next background", icon: <Shuffle />, onSelect: shuffleBackground },
              bg.personal && {
                label: "Use the hub's background",
                icon: <Users />,
                onSelect: () =>
                  savePrefs({ background: { ...withDefaults(prefs.background), source: null, source_dark: null } }).catch(toast.error),
              },
              bg.source.kind === "image" && {
                label: bg.style.blur ? "Remove blur" : "Blur background",
                onSelect: () => {
                  const style = withDefaults(bg.style);
                  const blur = style.blur ? 0 : 16;
                  if (bg.personal)
                    savePrefs({
                      background: { ...style, blur, source: prefs.background!.source, source_dark: prefs.background!.source_dark },
                    }).catch(toast.error);
                  else
                    savePrefs({ background: { ...style, blur, source: bg.src, source_dark: appearance.wallpaper_dark || null } }).catch(
                      toast.error,
                    );
                },
              },
            ],
          },
          {
            label: "Panels",
            icon: <SquareStack />,
            submenu: (["auto", "glass", "solid"] as const).map((id) => ({
              label: id === "auto" ? "Automatic" : id === "glass" ? "Glass" : "Solid",
              checked: (prefs.surfaces ?? "auto") === id,
              onSelect: () => savePrefs({ surfaces: id }).catch(toast.error),
            })),
          },
          isAdmin(user) && {
            label: "Hub theme",
            icon: <Palette />,
            submenu: (["auto", "light", "dark"] as const).map((id) => ({
              label: id === "auto" ? "Automatic" : id === "light" ? "Light" : "Dark",
              checked: appearance.theme === id,
              onSelect: () => setHubTheme(id),
            })),
          },
        ],
      },
      {
        items: [
          { label: "Copy page link", icon: <Link2 />, onSelect: () => copy(location.href, "Link") },
          { label: "Keyboard shortcuts", icon: <Keyboard />, hint: <Kbd combo="?" />, onSelect: openHelp },
        ],
      },
    );
    return out;
  };
}
