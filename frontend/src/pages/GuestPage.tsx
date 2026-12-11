import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Container, LayoutGrid, Plus } from "lucide-react";
import { api, canEdit, isAdmin, servicePath, type ProxmoxLink, type Service, type ServiceGrafana } from "../lib/api";
import { formatBytes, formatDuration, pct, formatNumber } from "../lib/format";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { useGrafana, serviceValues } from "../lib/grafana";
import { Breadcrumbs, Dot, Meter, errMsg, usePoll, type Crumb } from "../components/common";
import Snapshots from "../components/Snapshots";
import { GuestActions } from "../components/GuestPanel";
import { GuestBackups } from "../components/ProxmoxViews";
import { GuestRecipes } from "../components/Recipes";
import { GuestNotes } from "../components/GuestMeta";
import { DeployStackDialog } from "../components/Provision";
import { GrafanaFrame } from "../components/Grafana";
import { Dialog, ErrorState, PageSkeleton } from "../ui";
import { usePageTitle } from "../lib/title";

interface Detail {
  status: {
    status: string;
    name: string;
    cpu: number;
    cpus: number;
    mem: number;
    maxmem: number;
    disk: number;
    maxdisk: number;
    uptime: number;
    qmpstatus?: string;
  };
  config: Record<string, string | number>;
}

/** Config keys worth showing, in this order; disks and NICs are matched by prefix. */
const CONFIG_ROWS: { key: RegExp; label: (k: string) => string }[] = [
  { key: /^hostname$/, label: () => "Hostname" },
  { key: /^ostype$/, label: () => "OS type" },
  { key: /^sockets$/, label: () => "Sockets" },
  { key: /^cores$/, label: () => "Cores" },
  { key: /^memory$/, label: () => "Memory (MiB)" },
  { key: /^swap$/, label: () => "Swap (MiB)" },
  { key: /^(rootfs|mp\d+|scsi\d+|virtio\d+|sata\d+|ide\d+|efidisk\d+)$/, label: (k) => (k === "rootfs" ? "Root disk" : k) },
  { key: /^net\d+$/, label: (k) => k },
  { key: /^(bios|machine|agent)$/, label: (k) => k[0].toUpperCase() + k.slice(1) },
  { key: /^unprivileged$/, label: () => "Unprivileged" },
  { key: /^onboot$/, label: () => "Start at boot" },
  { key: /^tags$/, label: () => "Tags" },
];

function configSummary(config: Record<string, string | number>): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  for (const row of CONFIG_ROWS) {
    for (const k of Object.keys(config)
      .filter((k) => row.key.test(k))
      .sort()) {
      let v = String(config[k]);
      if (k === "onboot" || k === "unprivileged") v = v === "1" ? "Yes" : "No";
      if (k === "tags") v = v.split(";").join(", ");
      out.push({ label: row.label(k), value: v });
    }
  }
  return out;
}

/** One Proxmox guest: status, config, power and console, snapshots, backups and metrics. */
export default function GuestPage() {
  const { conn = "", node = "", kind = "", vmid = "" } = useParams();
  const link: ProxmoxLink = { connection_id: Number(conn), node, kind: kind as "lxc" | "qemu", vmid: Number(vmid) };
  const { user } = useAuth();
  const { data } = useServices();
  const { embed } = useGrafana();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deploying, setDeploying] = useState(false);
  // ⌘K "Run a recipe on …" opens the guest with ?recipe=1.
  const [params] = useSearchParams();

  const load = () =>
    api
      .get<Detail>(`/proxmox/${conn}/${encodeURIComponent(node)}/${kind}/${vmid}`)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((e) => setError(errMsg(e)));
  usePoll(load, 10000, [conn, node, kind, vmid]);

  const svc = data?.services.find((s) => s.proxmox?.connection_id === link.connection_id && s.proxmox.vmid === link.vmid);
  const st = detail?.status;
  const name = st?.name ?? (detail?.config.hostname as string | undefined) ?? (detail?.config.name as string | undefined) ?? `${vmid}`;
  // Through the linked service when there is one, otherwise from the Proxmox page.
  const crumbs: Crumb[] = svc
    ? [{ label: "Services", to: "/services" }, { label: svc.name, to: servicePath(svc.slug, "infrastructure") }, { label: "Guest" }]
    : [{ label: "Proxmox", to: "/proxmox" }, { label: `${name} (${vmid})` }];
  const grafana = svc?.grafana && "dashboard_uid" in svc.grafana ? (svc.grafana as ServiceGrafana) : null;
  const status = st ? (st.qmpstatus === "paused" ? "paused" : st.status) : "unknown";
  const on = st?.status === "running";
  usePageTitle(detail ? name : null, "Proxmox");

  return (
    <div>
      <Breadcrumbs items={crumbs} />
      <div className="page-head">
        <Dot status={status} />
        <h1>{name}</h1>
        <span className="pill">
          {kind === "lxc" ? "Container" : "VM"} {vmid} · {node}
        </span>
        {st && (
          <span className="subtle">
            {status}
            {on ? ` · up ${formatDuration(st.uptime)}` : ""}
          </span>
        )}
        <div className="grow" />
        {isAdmin(user) && detail && (
          <button className="desktop-only" onClick={() => setDeploying(true)}>
            <Container /> Deploy compose stack
          </button>
        )}
        {svc ? (
          <Link className="btn" to={servicePath(svc.slug)}>
            <LayoutGrid /> {svc.name}
          </Link>
        ) : canEdit(user) && detail ? (
          <button className="primary" onClick={() => setCreating(true)}>
            <Plus /> Create service from this guest
          </button>
        ) : null}
      </div>
      {deploying && <DeployStackDialog link={link} guestName={name} onClose={() => setDeploying(false)} />}
      {error && <ErrorState error={error} onRetry={load} title={detail ? "Couldn't refresh this guest" : "Couldn't read this guest"} />}
      {!detail && !error && <PageSkeleton panels={2} />}
      {/* Nothing below works if the guest can't be read at all. */}
      {detail && (
        <div className="grid-2">
          <div>
            <div className="glass panel">
              <div className="panel-head">
                <h3>Status</h3>
              </div>
              {st && (
                <div className="stack">
                  <dl className="kv">
                    <dt>CPU</dt>
                    <dd>
                      {on ? (
                        <Meter value={(st.cpu ?? 0) * 100} label={`${formatNumber((st.cpu ?? 0) * 100, 1)}% of ${st.cpus}`} />
                      ) : (
                        <span className="faint">{st.cpus} cores</span>
                      )}
                    </dd>
                    <dt>Memory</dt>
                    <dd>
                      {on ? (
                        <Meter value={pct(st.mem, st.maxmem)} label={`${formatBytes(st.mem)} / ${formatBytes(st.maxmem)}`} />
                      ) : (
                        <span className="faint">{formatBytes(st.maxmem)}</span>
                      )}
                    </dd>
                    {st.maxdisk > 0 && kind === "lxc" && (
                      <>
                        <dt>Disk</dt>
                        <dd>
                          <Meter value={pct(st.disk, st.maxdisk)} label={`${formatBytes(st.disk)} / ${formatBytes(st.maxdisk)}`} />
                        </dd>
                      </>
                    )}
                  </dl>
                  <GuestActions link={link} status={status} name={name} onDone={load} withBackup />
                </div>
              )}
            </div>
            {detail && (
              <div className="glass panel">
                <div className="panel-head">
                  <h3>Configuration</h3>
                </div>
                <dl className="kv">
                  {configSummary(detail.config).map((r) => (
                    <span className="contents" key={r.label}>
                      <dt>{r.label}</dt>
                      <dd className="break-all fs-ui">{r.value}</dd>
                    </span>
                  ))}
                </dl>
              </div>
            )}
            <GuestNotes link={link} config={detail.config} editor={canEdit(user)} onSaved={load} />
          </div>
          <div>
            {isAdmin(user) && <GuestRecipes target={{ ...link, name }} autoOpen={params.has("recipe")} />}
            <Snapshots link={link} running={on} />
            <GuestBackups link={link} />
          </div>
        </div>
      )}

      {grafana && embed.connected && svc && (
        <div className="glass panel">
          <div className="panel-head">
            <h3>{grafana.dashboard_title || "Metrics"}</h3>
            <div className="grow" />
            <Link to={servicePath(svc.slug, "metrics")}>Open on {svc.name}</Link>
          </div>
          <GrafanaFrame uid={grafana.dashboard_uid} vars={grafana.vars} values={serviceValues(svc)} title={`${name} metrics`} />
        </div>
      )}

      {creating && detail && <CreateServiceDialog link={link} name={name} onClose={() => setCreating(false)} />}
    </div>
  );
}

// --- create a service from the guest --------------------------------------------------------

function CreateServiceDialog({ link, name, onClose }: { link: ProxmoxLink; name: string; onClose: () => void }) {
  const nav = useNavigate();
  const { data, reload } = useServices();
  const groups = data?.groups ?? [];
  const [ips, setIps] = useState<string[] | null>(null);
  const [ipError, setIpError] = useState<string | null>(null);
  const [f, setF] = useState<{ name: string; ip: string; group_id: number | null }>({ name, ip: "", group_id: groups[0]?.id ?? null });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  usePoll(
    () => {
      api
        .get<{ interfaces: { name: string; ips: string[] }[]; error: string | null }>(
          `/proxmox/${link.connection_id}/${encodeURIComponent(link.node)}/${link.kind}/${link.vmid}/addresses`,
        )
        .then((r) => {
          const all = r.interfaces.flatMap((i) => i.ips);
          setIps(all);
          setIpError(r.error);
          // Prefer an IPv4 address.
          setF((x) => (x.ip ? x : { ...x, ip: all.find((a) => !a.includes(":")) ?? all[0] ?? "" }));
        })
        .catch((e) => setIpError(errMsg(e)));
    },
    600000,
    [],
  );

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await api.post<Service>("/services", { name: f.name, ip: f.ip || null, group_id: f.group_id, proxmox: link });
      await reload();
      nav(servicePath(s.slug, "settings"));
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Create service from this guest" onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Name
            <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus />
          </label>
          <label className="field">
            Group
            <select value={f.group_id ?? ""} onChange={(e) => setF({ ...f, group_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">No group</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field full">
            IP address
            <input
              value={f.ip}
              list="guest-ips"
              placeholder={ips === null ? "Looking…" : "10.0.0.20"}
              onChange={(e) => setF({ ...f, ip: e.target.value })}
            />
            <datalist id="guest-ips">
              {(ips ?? []).map((ip) => (
                <option key={ip} value={ip} />
              ))}
            </datalist>
            {ipError && (
              <span className="field-help">
                Couldn't read the guest's addresses{link.kind === "qemu" ? " (VMs need the QEMU guest agent)" : ""}. Type it in instead.
              </span>
            )}
          </label>
        </div>
        <div className="faint fs-sm">
          The service is linked to this guest, so its power controls, console, backups and snapshots show on the service's Infrastructure
          tab. You can add links, monitors and docs next.
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name.trim() || busy} onClick={create}>
            Create service
          </button>
        </div>
      </div>
    </Dialog>
  );
}
