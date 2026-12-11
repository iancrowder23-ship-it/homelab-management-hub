// Actions in the search palette (Cmd/Ctrl K): power a guest, run a monitor, open a console, toggle maintenance,
// copy a credential. Each one calls the same API as its button, so the server checks the role
// again; the palette only offers what the user's role allows.
import { api, canEdit, isAdmin, type Monitor, type SearchHit, type Service, type User } from "./api";
import { copyText } from "../components/VaultPanel";

export interface GuestRef {
  connId: number;
  node: string;
  kind: "lxc" | "qemu";
  vmid: number;
  name: string;
  status: string;
}

export interface PaletteAction {
  verb: Verb;
  title: string;
  subtitle?: string;
  /** Asked before running: the first Enter arms it, the second runs it. */
  confirm?: string;
  /** Runs the action; the returned text is shown as the result. */
  run?: () => Promise<string>;
  /** Or go somewhere instead. */
  to?: string;
}

export type Verb = "start" | "shutdown" | "reboot" | "stop" | "console" | "run" | "check" | "maintenance" | "copy" | "wake" | "recipe";

/** Words people type, and the verb they mean. "restart plex" → reboot. */
const ALIASES: Record<string, Verb> = {
  start: "start",
  boot: "start",
  "power on": "start",
  shutdown: "shutdown",
  "shut down": "shutdown",
  reboot: "reboot",
  restart: "reboot",
  stop: "stop",
  kill: "stop",
  "force stop": "stop",
  console: "console",
  shell: "console",
  terminal: "console",
  run: "run",
  test: "run",
  check: "check",
  maintenance: "maintenance",
  maint: "maintenance",
  silence: "maintenance",
  copy: "copy",
  password: "copy",
  wake: "wake",
  wol: "wake",
  recipe: "recipe",
  setup: "recipe",
  install: "recipe",
  update: "recipe",
};

/** Splits "restart plex" into ("reboot", "plex"). No verb: (null, the whole query). */
export function parseVerb(q: string): { verb: Verb | null; rest: string } {
  const lower = q.trim().toLowerCase();
  for (const word of Object.keys(ALIASES).sort((a, b) => b.length - a.length)) {
    if (lower === word || lower.startsWith(`${word} `)) return { verb: ALIASES[word], rest: lower.slice(word.length).trim() };
  }
  return { verb: null, rest: lower };
}

export const guestUrl = (g: GuestRef) => `/proxmox/${g.connId}/${encodeURIComponent(g.node)}/${g.kind}/${g.vmid}`;

async function power(g: GuestRef, action: string, done: string): Promise<string> {
  await api.post(`/proxmox/${g.connId}/${encodeURIComponent(g.node)}/${g.kind}/${g.vmid}/action`, { action });
  return `${g.name} ${done}`;
}

export function guestActions(g: GuestRef, user: User | null): PaletteAction[] {
  if (!canEdit(user)) return [];
  const sub = `${g.kind === "lxc" ? "Container" : "VM"} ${g.vmid} · ${g.status}`;
  const out: PaletteAction[] = [];
  if (g.status === "running") {
    out.push(
      {
        verb: "shutdown",
        title: `Shut down ${g.name}`,
        subtitle: sub,
        confirm: `shut down ${g.name}`,
        run: () => power(g, "shutdown", "is shutting down"),
      },
      {
        verb: "reboot",
        title: `Reboot ${g.name}`,
        subtitle: sub,
        confirm: `reboot ${g.name}`,
        run: () => power(g, "reboot", "is rebooting"),
      },
      {
        verb: "stop",
        title: `Force stop ${g.name}`,
        subtitle: sub,
        confirm: `force stop ${g.name}`,
        run: () => power(g, "stop", "was stopped"),
      },
    );
    if (isAdmin(user))
      out.push({
        verb: "console",
        title: `Open console on ${g.name}`,
        subtitle: sub,
        to: `/console/${g.connId}/${encodeURIComponent(g.node)}/${g.kind}/${g.vmid}`,
      });
    if (isAdmin(user)) out.push({ verb: "recipe", title: `Run a recipe on ${g.name}`, subtitle: sub, to: `${guestUrl(g)}?recipe=1` });
  } else if (g.status === "paused" || g.status === "suspended") {
    out.push({ verb: "start", title: `Resume ${g.name}`, subtitle: sub, run: () => power(g, "resume", "is resuming") });
  } else {
    out.push({ verb: "start", title: `Start ${g.name}`, subtitle: sub, run: () => power(g, "start", "is starting") });
  }
  return out;
}

export function serviceActions(s: Service, user: User | null): PaletteAction[] {
  if (!canEdit(user)) return [];
  const out: PaletteAction[] = [];
  if (s.monitors.length > 0) {
    out.push({
      verb: "check",
      title: `Check all monitors of ${s.name}`,
      subtitle: `${s.monitors.length} monitor${s.monitors.length === 1 ? "" : "s"}`,
      run: async () => {
        const r = await api.post<{ status: string }[]>(`/services/${s.id}/check`);
        const down = r.filter((m) => m.status !== "up").length;
        return down ? `${s.name}: ${down} of ${r.length} not up` : `${s.name}: all ${r.length} up`;
      },
    });
  }
  if (s.mac) {
    out.push({
      verb: "wake",
      title: `Wake ${s.name}`,
      subtitle: `Wake-on-LAN to ${s.mac}`,
      run: async () => {
        const r = await api.post<{ sent_to: string[] }>(`/services/${s.id}/wake`);
        return `Wake packet sent to ${r.sent_to.join(" and ")}`;
      },
    });
  }
  out.push(
    s.maintenance
      ? {
          verb: "maintenance",
          title: `End maintenance on ${s.name}`,
          subtitle: s.maintenance.reason ?? undefined,
          run: async () => {
            await api.post(`/services/${s.id}/maintenance`, { enabled: false });
            return `Maintenance on ${s.name} ended`;
          },
        }
      : {
          verb: "maintenance",
          title: `Start maintenance on ${s.name}`,
          subtitle: "Silences its alerts until you end it",
          run: async () => {
            await api.post(`/services/${s.id}/maintenance`, { enabled: true });
            return `${s.name} is in maintenance`;
          },
        },
  );
  return out;
}

export function monitorActions(m: Monitor | Service["monitors"][number], user: User | null, where?: string): PaletteAction[] {
  if (!canEdit(user)) return [];
  return [
    {
      verb: "run",
      title: `Run monitor ${m.name}`,
      subtitle: [where, m.type.toUpperCase(), m.status].filter(Boolean).join(" · "),
      run: async () => {
        const r = await api.post<{ status: string; message?: string | null; latency_ms?: number | null }>(`/monitors/${m.id}/run`);
        return `${m.name}: ${r.status}${r.latency_ms != null ? ` in ${r.latency_ms} ms` : ""}${r.status !== "up" && r.message ? ` (${r.message})` : ""}`;
      },
    },
  ];
}

export function vaultActions(h: SearchHit, user: User | null): PaletteAction[] {
  if (!canEdit(user) || !h.vault_id) return [];
  const where = (h.subtitle ?? "").split(" · ")[0];
  if (h.vault_type === "totp") {
    return [
      {
        verb: "copy",
        title: `Copy code for ${h.title}`,
        subtitle: where,
        run: async () => {
          const r = await api.get<{ code: string }>(`/vault/${h.vault_id}/totp`);
          await copyText(r.code);
          return `Code copied (${r.code.slice(0, 3)} ${r.code.slice(3)})`;
        },
      },
    ];
  }
  return [
    {
      verb: "copy",
      title: `Copy ${h.vault_type === "note" ? "note" : "password"} for ${h.title}`,
      subtitle: where,
      run: async () => {
        const r = await api.post<{ secret: string }>(`/vault/${h.vault_id}/reveal?copy=true`);
        await copyText(r.secret);
        return "Copied. The clipboard is not cleared automatically.";
      },
    },
  ];
}
