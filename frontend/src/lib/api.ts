// Thin fetch wrapper + shared types for the hub API.
import type { CardLayout, Corners, FontId, Look, PaletteId, TextSize, TimeFormat } from "./look";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

// Connection state for the "can't reach the hub" banner: a failed fetch, or nginx answering
// 502-504 because the API container is down, means offline; any other answer means online.
let offline = false;
function setOffline(value: boolean) {
  if (value === offline) return;
  offline = value;
  window.dispatchEvent(new Event(value ? "hub:offline" : "hub:online"));
}

/** Pings /api/health; true (and the banner clears) when the hub answers. */
export async function checkConnection(): Promise<boolean> {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    setOffline(!res.ok);
    return res.ok;
  } catch {
    setOffline(true);
    return false;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        "X-Requested-With": "homelab-hub",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    setOffline(true);
    throw new ApiError(0, "Can't reach the hub. Check your connection.");
  }
  if (res.status >= 502 && res.status <= 504) {
    setOffline(true);
    throw new ApiError(res.status, "The hub isn't answering right now.");
  }
  setOffline(false);
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = data?.detail;
    const msg =
      typeof detail === "string" ? detail : Array.isArray(detail) ? detail.map((d: { msg: string }) => d.msg).join("; ") : res.statusText;
    if (res.status === 401 && !path.startsWith("/auth/")) window.dispatchEvent(new Event("hub:unauthorized"));
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

/** POST that returns a file; saves it with the server's filename. */
async function download(path: string, body: unknown): Promise<void> {
  const res = await fetch(`/api${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "X-Requested-With": "homelab-hub", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiError(res.status, typeof data?.detail === "string" ? data.detail : res.statusText);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "download";
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const api = {
  download,
  get: <T>(p: string) => request<T>("GET", p),
  post: <T>(p: string, b?: unknown) => request<T>("POST", p, b ?? {}),
  put: <T>(p: string, b?: unknown) => request<T>("PUT", p, b ?? {}),
  patch: <T>(p: string, b?: unknown) => request<T>("PATCH", p, b ?? {}),
  del: <T = void>(p: string) => request<T>("DELETE", p),
};

// --- types -------------------------------------------------------------------

export type Role = "viewer" | "editor" | "admin";

export interface User {
  id: number;
  username: string;
  display_name: string | null;
  role: Role;
  totp_enabled: boolean;
  /** False when an admin turned off 2FA for this viewer or editor: password-only sign-in. */
  totp_required: boolean;
  is_active: boolean;
  preferences: Preferences;
  created_at: string;
  last_login_at: string | null;
}

/** Per-user UI state, stored in `users.preferences` (PUT /me/preferences merges keys). */
export interface Preferences {
  pinned?: number[] | null;
  collapsed_groups?: Record<string, boolean> | null;
  services_view?: "grid" | "list" | null;
  services_sort?: "manual" | "name" | "status" | null;
  hide_header_widgets?: boolean | null;
  /** Per-user layout: services hidden for this user, and their own group order. */
  hidden_services?: number[] | null;
  group_order?: number[] | null;
  /** Glass or solid panels; "auto" follows the system's reduce-transparency setting. */
  surfaces?: "auto" | "glass" | "solid" | null;
  /** Their own background, on top of the hub's. */
  background?: BackgroundPref | null;
  /** false: the browser's own right-click menu instead of the hub's. */
  context_menu?: boolean | null;
  /** Their own theme, accent, font, text size, density, corners, card layout and clock. */
  look?: LookPref | null;
}

export interface AuthStatus {
  setup_required: boolean;
  setup_token_required: boolean;
  stage: "mfa" | "enroll" | "full" | null;
  user: User | null;
}

export interface Group {
  id: number;
  name: string;
  icon: string | null;
  position: number;
  collapsed: boolean;
  columns: number;
}

export interface MonitorBrief {
  id: number;
  name: string;
  type: string;
  status: "up" | "down" | "warn" | "unknown";
  last_latency_ms: number | null;
  last_checked: string | null;
  last_message: string | null;
}

export interface Monitor extends MonitorBrief {
  service_id: number | null;
  target: string;
  interval_seconds: number;
  timeout_seconds: number;
  expected_status: number | null;
  config: Record<string, unknown>;
  enabled: boolean;
  /** Heartbeat monitors, editors and admins only: the check-in path (/api/hooks/push/…). */
  push_path?: string;
  last_push?: { at: string; status: string; msg?: string | null } | null;
}

export interface WidgetT {
  id: number;
  service_id: number | null;
  type: string;
  title: string | null;
  area: "card" | "header";
  position: number;
  config: Record<string, unknown>;
  secrets_set: string[];
}

export interface ProxmoxLink {
  connection_id: number;
  node: string;
  kind: "lxc" | "qemu";
  vmid: number;
}

export interface ServiceLink {
  label: string;
  url: string;
  icon: string | null;
}

export interface ServicePort {
  port: number;
  protocol: "tcp" | "udp";
  label: string | null;
}

export interface ServiceCommand {
  label: string;
  command: string;
}

export interface Maintenance {
  since: string;
  until: string | null;
  reason: string | null;
}

export type DependencyKind = "runs_on" | "depends_on";

export interface ServiceDependency {
  id: number;
  kind: DependencyKind;
  name: string | null;
  slug: string | null;
}

export interface Service {
  id: number;
  group_id: number | null;
  name: string;
  slug: string;
  icon: string | null;
  /** The hub picks the logo itself (and may update it); off when chosen by hand. */
  icon_auto: boolean;
  /** The first link's URL (the card's ↗ target), or null. */
  url: string | null;
  links: ServiceLink[];
  description: string | null;
  ip: string | null;
  host: string | null;
  tags: string[];
  position: number;
  show_on_dashboard: boolean;
  proxmox: ProxmoxLink | null;
  maintenance: Maintenance | null;
  /** Worst status of the service's own enabled monitors. */
  status: "up" | "down" | "warn" | "unknown" | null;
  /** Dependencies (direct or further down) that are down, nearest first. */
  degraded_by: string[];
  dependencies: ServiceDependency[];
  monitors: MonitorBrief[];
  widgets: WidgetT[];
  /** For Wake-on-LAN. */
  mac: string | null;
  // Only from GET /services/:key (the full record):
  notes?: string | null;
  ports?: ServicePort[];
  commands?: ServiceCommand[];
  owner_id?: number | null;
  owner?: { id: number; name: string } | null;
  version?: string | null;
  last_updated_on?: string | null;
  update_notes?: string | null;
  dependents?: { id: number; name: string; slug: string; kind: DependencyKind }[];
  grafana?: ServiceGrafana | Record<string, never>;
  grafana_alerts?: GrafanaAlert[];
  wol_broadcast?: string | null;
  updated_at?: string;
  created_at?: string;
}

export interface Uptime {
  service: Record<UptimeWindow, number | null>;
  monitors: ({ id: number; name: string } & Record<UptimeWindow, number | null>)[];
}
export type UptimeWindow = "24h" | "7d" | "30d";

export interface ActivityEntry {
  at: string;
  source: "hub" | "proxmox";
  category: "changes" | "vault" | "docs" | "monitors" | "proxmox" | "maintenance";
  action: string;
  title: string;
  target: string | null;
  user: string | null;
  detail: Record<string, unknown>;
  severity: "good" | "bad" | "warn" | "info";
}

export interface ServiceTemplate {
  key: string;
  name: string;
  category: string;
  icon: string;
  port: number;
  widget: string | null;
  scheme: string;
  health_path: string;
  description: string;
  tags: string[];
}

export interface DirectoryUser {
  id: number;
  username: string;
  display_name: string | null;
}

export interface Dashboard {
  groups: Group[];
  services: Service[];
  header_widgets: WidgetT[];
  bookmarks: Bookmark[];
}

export interface Bookmark {
  id: number;
  category: string;
  name: string;
  url: string;
  icon: string | null;
  abbr: string | null;
  description: string | null;
  position: number;
}

/** POST /import/homepage/preview (and, with `created`, POST /import/homepage). */
export interface HomepageWidgetPlan {
  homepage_type: string;
  hub_type: string | null;
  needs: string[];
  note: string | null;
  skip: boolean;
}

export interface HomepagePlan {
  groups: { name: string; exists: boolean }[];
  services: {
    group: string;
    name: string;
    url: string | null;
    icon: string | null;
    description: string | null;
    exists: boolean;
    widgets: HomepageWidgetPlan[];
    monitors: { type: string; target: string; name: string }[];
    notes: string[];
  }[];
  header_widgets: HomepageWidgetPlan[];
  bookmarks: { category: string; name: string; url: string; icon: string | null; exists: boolean }[];
  unmatched: { where: string; homepage_type: string; note: string | null }[];
  warnings: string[];
  summary: Record<
    "groups" | "services" | "services_skipped" | "widgets" | "monitors" | "bookmarks" | "bookmarks_skipped" | "unmatched",
    number
  >;
  created?: Record<"groups" | "services" | "widgets" | "monitors" | "bookmarks", number>;
}

export interface ServiceRef {
  id: number;
  name: string;
  slug: string;
  icon: string | null;
}

export interface Doc {
  id: number;
  /** Null for a library doc: it reaches services only through its tags. */
  service_id: number | null;
  title: string;
  content: string;
  tags: string[];
  updated_at: string;
  /** On a service's Docs tab: the tags that put this doc there (empty for the service's own). */
  via: string[];
  service?: ServiceRef | null;
  /** The other services this doc shows on through its tags. */
  reaches?: (ServiceRef & { via: string[] })[];
}

/** GET /tags: a tag in use and how much carries it (vault only for editors). */
export interface TagCount {
  tag: string;
  services: number;
  docs: number;
  vault?: number;
}

export interface VaultItem {
  id: number;
  /** Null for shared items (Wi-Fi, router, ISP…) that belong to no service. */
  service_id: number | null;
  type: "password" | "totp" | "note";
  name: string;
  username: string | null;
  url: string | null;
  notes: string | null;
  issuer?: string | null;
  tags: string[];
  pinned: boolean;
  updated_at: string;
  /** On a service's Vault tab: the tags that put another service's (or a shared) item there. */
  via?: string[];
  service?: ServiceRef | null;
}

export interface FieldDef {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
  kind: "text" | "url" | "json" | "stats" | "textarea" | "bool" | "number";
  placeholder: string | null;
  help: string | null;
}

export interface WidgetType {
  key: string;
  name: string;
  category: string;
  kind: "api" | "internal" | "frontend";
  description: string;
  icon: string | null;
  fields: FieldDef[];
  stats: { label: string; path: string; fn: string; fmt: string }[];
}

export interface WidgetItem {
  label: string;
  value: unknown;
  fmt: string;
  tone?: "good" | "warn" | "bad";
}

export interface PveResource {
  id: string;
  type: "node" | "lxc" | "qemu" | "storage";
  node: string;
  status: string;
  name?: string;
  vmid?: number;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  uptime?: number;
  template?: number;
  tags?: string;
  storage?: string;
}

export interface PveConnectionResources {
  id: number;
  name: string;
  base_url: string;
  error: string | null;
  nodes: PveResource[];
  guests: PveResource[];
  storage: PveResource[];
}

export interface PveConnection {
  id: number;
  name: string;
  base_url: string;
  auth_mode: "token" | "password";
  token_id: string | null;
  username: string | null;
  verify_tls: boolean;
  /** Command access (SSH) for recipes is on. */
  ssh_enabled: boolean;
}

export interface Appearance {
  title: string;
  theme: "auto" | "light" | "dark";
  accent: string;
  /** Preset name, "bg:<id>" for an uploaded image, or an image URL. */
  wallpaper: string;
  /** Optional different background while the dark theme is on ("" = same as `wallpaper`). */
  wallpaper_dark: string;
  background: BackgroundStyle;
  glass_blur: number;
  glass_opacity: number;
  card_style: "compact" | "comfortable" | "spacious";
  show_descriptions: boolean;
  /** Look defaults (src/lib/look.ts); each user can override them in preferences.look. */
  accent_dark: string;
  palette: PaletteId;
  font: FontId;
  text_size: TextSize;
  corners: Corners;
  card_layout: CardLayout;
  time_format: TimeFormat;
  /** Extra CSS applied after the built-in styles (admins only). */
  custom_css: string;
}

/** A user's own look; null or missing = the hub's default for that key. */
export type LookPref = { [K in keyof Look]?: Look[K] | null };

/** How a background image is fitted and toned. */
export interface BackgroundStyle {
  fit: "smart" | "fill" | "fit" | "stretch" | "center" | "tile";
  /** Focal point, percent from the left / top. */
  x: number;
  y: number;
  zoom: number;
  blur: number;
  auto_dim: boolean;
  dim: number;
  saturation: number;
  backdrop: "blur" | "color" | "none";
  parallax: boolean;
}

/** A user's own background; `source` null means "use the hub's". */
export interface BackgroundPref extends BackgroundStyle {
  source: string | null;
  source_dark: string | null;
}

/** What the browser measured when the image was uploaded. */
export interface BackgroundMeta {
  luma?: number;
  busy?: number;
  color?: string;
  focus?: [number, number];
  original?: [number, number];
}

export interface BackgroundImage {
  id: number;
  scope: "hub" | "personal";
  mine: boolean;
  name: string;
  content_type: string;
  width: number;
  height: number;
  size: number;
  meta: BackgroundMeta;
  url: string;
  thumb_url: string;
  created_at: string;
}

export interface SearchHit {
  kind: "service" | "doc" | "vault" | "guest" | "bookmark";
  title: string;
  subtitle?: string | null;
  slug?: string | null;
  icon?: string | null;
  url?: string | null;
  doc_id?: number;
  vault_id?: number;
  vault_type?: "password" | "totp" | "note";
  category?: string;
}

/** Site URL for a service; `tab` is "docs", "vault", … (Overview has no suffix). */
export const servicePath = (slug: string, tab?: string | null) =>
  `/services/${encodeURIComponent(slug)}${tab && tab !== "overview" ? `/${tab}` : ""}`;

export const canEdit = (u: User | null) => !!u && (u.role === "editor" || u.role === "admin");
export const isAdmin = (u: User | null) => !!u && u.role === "admin";

export interface ChannelType {
  key: string;
  name: string;
  description: string;
  fields: FieldDef[];
  /** Only as a personal channel (Settings → Account), e.g. app notifications. */
  personal_only: boolean;
}

export interface NotificationChannel {
  id: number;
  name: string;
  type: string;
  config: Record<string, unknown>;
  secrets_set: string[];
  events: string[];
  enabled: boolean;
  /** Only alerts about these services (empty: every service). */
  service_ids: number[];
  quiet: QuietHours;
  digest: DigestSettings;
  in_quiet_hours: boolean;
  personal: boolean;
  last_sent_at: string | null;
  last_error: string | null;
}

export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
  timezone: string;
  /** "Down" alerts still go out during quiet hours. */
  urgent: boolean;
}

export interface DigestSettings {
  enabled: boolean;
  hour: number;
  timezone: string;
}

export interface PveStorage {
  storage: string;
  type: string;
  content: string;
  active?: number;
  enabled?: number;
  shared?: number;
  used?: number;
  avail?: number;
  total?: number;
}

export interface PveBackup {
  volid: string;
  vmid?: number;
  size: number;
  ctime: number;
  notes?: string;
  protected?: number;
  format?: string;
  subtype?: string;
  storage?: string; // added by the UI
  node?: string; // added by the UI
}

export interface PveTask {
  upid: string;
  node: string;
  type: string;
  id?: string;
  user: string;
  starttime: number;
  endtime?: number;
  status?: string;
}

// --- Grafana and Prometheus (Phase 3) -------------------------------------------------------

/** GET /integrations/grafana/embed: what the browser needs to embed panels. */
export interface GrafanaEmbed {
  connected: boolean;
  mode?: "proxy" | "direct";
  /** "/grafana" (through the hub) or Grafana's own address. */
  base?: string;
  metrics_dashboards?: DashboardRef[];
}

export interface DashboardRef {
  uid: string;
  title: string;
  vars: Record<string, string>;
}

export interface ServiceGrafana {
  dashboard_uid: string;
  dashboard_title: string | null;
  vars: Record<string, string>;
}

export interface GrafanaAlert {
  name: string;
  summary: string | null;
  severity: string | null;
  url: string | null;
  starts_at: string | null;
}

export interface GrafanaSettings {
  configured: boolean;
  url?: string;
  mode?: "proxy" | "direct";
  browser_url?: string | null;
  prometheus_url?: string | null;
  verify_tls?: boolean;
  admin_as_editor?: boolean;
  token_set?: boolean;
  metrics_dashboards?: DashboardRef[];
}

export interface GrafanaDashboard {
  uid: string;
  title: string;
  folder: string | null;
  tags: string[];
}

export interface GrafanaDashboardDetail {
  uid: string;
  title: string;
  panels: { id: number; title: string; type: string | null }[];
  variables: string[];
}

// --- Phase 4 -----------------------------------------------------------------------------------

/** GET /vault: an item with the service it belongs to (null when shared). */
export interface VaultRow extends VaultItem {
  service: ServiceRef | null;
  /** Docs this item is linked to (GET /vault only). */
  docs?: { id: number; title: string }[];
}

export interface PveSnapshot {
  name: string;
  description?: string;
  snaptime?: number;
  vmstate?: number;
  parent?: string;
  /** The snapshot the guest is running from now. */
  current: boolean;
}

export interface Delivery {
  id: number;
  event: string;
  title: string;
  ok: boolean;
  attempts: number;
  error: string | null;
  pending: boolean;
  created_at: string;
  finished_at: string | null;
}

export interface HubMaintenance {
  since: string;
  until: string | null;
  reason: string | null;
  by: string | null;
}

export interface Incident {
  id: number;
  title: string;
  status: "open" | "resolved";
  severity: "down" | "warn" | "info";
  service_id: number | null;
  service: { id: number; name: string; slug: string; icon: string | null } | null;
  monitor_id: number | null;
  started_at: string;
  resolved_at: string | null;
  minutes: number;
  cause: string | null;
  notes: string | null;
  automatic: boolean;
  updated_at: string;
}

export interface MaintenanceWindow {
  id?: string;
  name: string;
  /** 0 = Monday … 6 = Sunday, in ``timezone``. */
  days: number[];
  start: string;
  minutes: number;
  timezone: string;
  service_ids: number[];
  enabled: boolean;
  open?: boolean;
  next_open?: string | null;
}

/** A recurring window that is open right now (GET /maintenance). */
export interface OpenWindow {
  id: string;
  name: string;
  closes_at: string;
  service_ids: number[];
}

export interface BackupSchedule {
  enabled: boolean;
  frequency: "daily" | "weekly";
  hour: number;
  weekday: number;
  timezone: string;
  keep: number;
  include_history: boolean;
  directory: string;
}

export interface BackupScheduleInfo {
  schedule: BackupSchedule;
  state: {
    last_attempt_at?: string;
    last_ok?: boolean;
    last_error?: string | null;
    last_file?: string;
    last_success_at?: string;
    last_size?: number;
  };
  folder_error: string | null;
  next_run: string | null;
  files: { name: string; size: number; created_at: string }[];
}

export interface AuditEntry {
  id: number;
  user: string | null;
  action: string;
  target: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
  created_at: string;
}

/** `/proxmox/:conn/:node/:kind/:vmid`, the guest page. */
export const guestPath = (l: { connection_id: number; node: string; kind: string; vmid: number }) =>
  `/proxmox/${l.connection_id}/${encodeURIComponent(l.node)}/${l.kind}/${l.vmid}`;

// --- Phase 5 add-ons ---------------------------------------------------------------

export interface InventoryRow {
  id: number;
  name: string;
  slug: string;
  icon: string | null;
  group: string | null;
  host: string | null;
  ip: string | null;
  ports: ServicePort[];
  mac: string | null;
  url: string | null;
  proxmox: ProxmoxLink | null;
  status: "up" | "down" | "warn" | "unknown" | null;
  shared_with: string[];
  port_clashes: { port: number; protocol: string; service: string }[];
  mac_clash: string[];
}

export interface Inventory {
  services: InventoryRow[];
  summary: { services: number; with_address: number; addresses: number; port_clashes: number };
}

export interface FillSuggestion {
  service_id: number;
  name: string;
  field: "ip" | "mac";
  value: string;
  source: string;
}

export interface CertificateRow {
  monitor_id: number;
  name: string;
  type: "tls" | "domain";
  target: string;
  status: "up" | "down" | "warn" | "unknown";
  enabled: boolean;
  message: string | null;
  last_checked: string | null;
  expires_on: string | null;
  days_left: number | null;
  warn_days: number | null;
  service: { name: string; slug: string } | null;
}

export interface Container {
  id: string;
  name: string;
  image: string | null;
  state: string | null;
  status: string | null;
  ports: string[];
}

export interface ContainerSource {
  widget_id: number;
  type: string;
  title: string | null;
  containers: Container[];
  error: string | null;
}

export interface DocVersion {
  id: number;
  title: string;
  created_at: string;
  author: string | null;
  length: number;
  content?: string;
}

export interface Attachment {
  id: number;
  doc_id: number;
  filename: string;
  content_type: string;
  size: number;
  created_at: string;
}

export interface Passkey {
  id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

export interface Schedule {
  frequency: "daily" | "weekly";
  hour: number;
  weekday: number;
  timezone: string;
}

export interface Automation {
  id: number;
  name: string;
  kind: "guest_backup" | "recipe" | "recipe_on_new" | "monitor_webhook";
  enabled: boolean;
  config: Record<string, unknown>;
  schedule: Schedule | Record<string, never>;
  headers_set: string[];
  /** Recipe automations: the secret variables that have a stored value. */
  secrets_set: string[];
  last_run_at: string | null;
  last_ok: boolean | null;
  last_message: string | null;
  next_run_at: string | null;
  created_at: string;
}

export type RecipeStepType = "run" | "host" | "restart";
export type HostAction = "docker-ready" | "tun-device";

export interface RecipeStep {
  name: string;
  type: RecipeStepType;
  run?: string;
  action?: HostAction | null;
  options?: { apparmor?: boolean };
}

export interface RecipeVariable {
  name: string;
  label: string;
  default: string;
  secret: boolean;
  required: boolean;
  help: string;
}

export interface Recipe {
  id: number;
  name: string;
  description: string;
  applies_to: "any" | "lxc" | "qemu";
  steps: RecipeStep[];
  variables: RecipeVariable[];
  library_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface LibraryRecipe extends Omit<Recipe, "id" | "library_key" | "created_at" | "updated_at"> {
  key: string;
  added: boolean;
}

export type RunStatus = "queued" | "running" | "ok" | "failed" | "cancelled";

export interface RecipeRun {
  id: number;
  batch: string;
  recipe_id: number | null;
  recipe_name: string;
  automation_id: number | null;
  connection_id: number;
  node: string;
  kind: "lxc" | "qemu";
  vmid: number;
  guest_name: string;
  trigger: string;
  status: RunStatus;
  step: number;
  step_count: number;
  message: string;
  snapshot: string | null;
  rolled_back: boolean;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  user: string | null;
}

export interface RecipeRunDetail extends RecipeRun {
  log: string;
  log_offset: number;
  log_size: number;
}

/** A guest picked for a run: the same shape the API takes. */
export interface RunTarget {
  connection_id: number;
  node: string;
  kind: "lxc" | "qemu";
  vmid: number;
  name?: string;
}

/** GET /command-access/{conn}: how the hub reaches a node to run recipes. */
export interface CommandAccess {
  connection_id: number;
  enabled: boolean;
  host: string | null;
  default_host: string | null;
  port: number;
  user: string;
  host_key_fingerprint: string | null;
  public_key: string;
  install_script: string;
  uninstall_script: string;
  helper_version: number;
}

/** POST /icons/detect: the logo the hub would pick for a service. */
export interface LogoDetection {
  icon: string | null;
  source: "widget" | "name" | "host" | "port" | "description" | "page" | "favicon" | null;
  matched: string | null;
  candidates: string[];
}

export interface LogoFillResult {
  updated: { id: number; name: string; icon: string; source: string }[];
  unknown: { id: number; name: string }[];
}

// --- Cloudflare -----------------------------------------------------------------------------

export interface CloudflareSettings {
  configured: boolean;
  token_set?: boolean;
  account_id?: string | null;
  zone_ids?: string[];
  permissions: { name: string; why: string }[];
}

export interface CfZone {
  id: string;
  name: string;
  status: string | null;
  paused: boolean;
  plan: string | null;
  account_id: string | null;
  account_name: string | null;
  name_servers: string[];
}

export interface CfTotals {
  requests: number;
  cached_requests: number;
  bytes: number;
  cached_bytes: number;
  threats: number;
  page_views: number;
  cached_pct: number | null;
  uniques_peak: number;
}

export interface CfCertificate {
  id: string;
  type: string | null;
  status: string | null;
  hosts: string[];
  authority: string | null;
  issuer: string | null;
  expires_on: string | null;
  days_left: number | null;
}

export interface CfZoneSummary extends CfZone {
  settings: Record<string, string> | null;
  under_attack: boolean;
  traffic: CfTotals | null;
  series: { ts: string; requests: number }[];
  certificates: { count: number; soonest: CfCertificate | null } | null;
  errors: Record<string, string>;
}

export interface CfOverview {
  zones: CfZoneSummary[];
  tunnels: { count: number; by_status: Record<string, number>; error: string | null };
}

export type CfRange = "24h" | "7d" | "30d";

export interface CfTraffic {
  range: CfRange;
  totals: CfTotals;
  series: { ts: string; requests: number; cached: number; bytes: number; threats: number }[];
  countries: { country: string; requests: number; threats: number }[];
  statuses: Record<"2xx" | "3xx" | "4xx" | "5xx", number>;
}

export interface CfSecurity {
  range: CfRange;
  total: number;
  by_action: Record<string, number>;
  by_source: Record<string, number>;
  events: {
    at: string;
    action: string;
    source: string;
    ip: string;
    country: string;
    host: string;
    path: string;
    method: string;
    rule: string | null;
    user_agent: string | null;
  }[];
}

export interface CfTunnel {
  id: string;
  account_id: string;
  name: string;
  status: "healthy" | "degraded" | "down" | "inactive" | string;
  created_at: string | null;
  active_at: string | null;
  inactive_at: string | null;
  remote_config: boolean;
  connections: {
    colo: string | null;
    origin_ip: string | null;
    opened_at: string | null;
    version: string | null;
    pending_reconnect: boolean;
  }[];
  connectors: number;
  routes: { hostname: string; service: string; path: string | null }[];
}

export interface CfServiceRef {
  id: number;
  name: string;
  slug: string;
  icon: string | null;
}

export interface CfDnsRecord {
  zone: string;
  zone_id: string;
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  ttl: number;
  comment: string | null;
  tunnel: { id: string; name: string; status: string } | null;
  services: CfServiceRef[];
  notes: { tone: "bad" | "warn" | "info"; text: string }[];
}

export interface CfDns {
  records: CfDnsRecord[];
  missing: { service: CfServiceRef; host: string }[];
  summary: { records: number; linked: number; problems: number; missing: number };
  errors: Record<string, string>;
}
