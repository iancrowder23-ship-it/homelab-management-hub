// Making things on Proxmox (admin): the new-container wizard and "deploy a compose stack".
// Both start a job on the hub and show its progress here.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { api, guestPath, servicePath, type ProxmoxLink, type PveConnectionResources } from "../lib/api";
import { formatBytes, localZone } from "../lib/format";
import { useServices } from "../lib/services";
import { errMsg, usePoll } from "./common";
import { Dialog, Skeleton } from "../ui";

export interface Job {
  id: string;
  kind: "new_container" | "deploy_stack";
  state: "running" | "ok" | "failed";
  message: string;
  steps: { at: string; text: string }[];
  connection_id: number;
  node?: string;
  vmid?: number;
  service_slug?: string;
  run_id?: number;
}

/** Live progress of a job; links to the guest and its service when done. */
export function JobProgress({ jobId, onFinished }: { jobId: string; onFinished?: (job: Job) => void }) {
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const done = job && job.state !== "running";
  usePoll(
    () => {
      if (done) return;
      api
        .get<Job>(`/proxmox/jobs/${jobId}`)
        .then((j) => {
          setJob(j);
          if (j.state !== "running") onFinished?.(j);
        })
        .catch((e) => setError(errMsg(e)));
    },
    1500,
    [jobId, done],
  );
  if (error) return <div className="error-text">{error}</div>;
  if (!job) return <Skeleton lines={2} />;
  return (
    <div className="stack">
      <div className="row gap-6">
        {job.state === "running" ? (
          <Loader2 className="spin" />
        ) : job.state === "ok" ? (
          <CheckCircle2 color="var(--good)" />
        ) : (
          <XCircle color="var(--bad)" />
        )}
        <strong className="grow">{job.message}</strong>
      </div>
      <div className="job-log" aria-live="polite">
        {job.steps.map((s, i) => (
          <div key={i}>
            <span className="faint">{new Date(s.at).toLocaleTimeString()}</span> {s.text}
          </div>
        ))}
      </div>
      {job.state !== "running" && (
        <div className="row wrap gap-10">
          {job.vmid && job.node && (
            <Link className="btn" to={guestPath({ connection_id: job.connection_id, node: job.node, kind: "lxc", vmid: job.vmid })}>
              Open container {job.vmid}
            </Link>
          )}
          {job.service_slug && (
            <Link className="btn" to={servicePath(job.service_slug)}>
              Open its service page
            </Link>
          )}
          {job.run_id && (
            <Link className="btn ghost" to="/settings/automations?tab=history">
              Setup log
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

interface CreateOptions {
  nextid: number;
  templates: { volid: string; name: string; size: number | null }[];
  storages: { storage: string; type: string; avail: number | null; total: number | null }[];
  bridges: string[];
  recipes: { id: number; name: string; applies_to: string; needs: string[] }[];
  command_access: boolean;
}

/** Proxmox → New container: template, size, network, sign-in, setup, and a service page. */
export function NewContainerDialog({ data, onClose }: { data: PveConnectionResources[]; onClose: () => void }) {
  const { data: dash } = useServices();
  const conns = data.filter((c) => !c.error && c.nodes.some((n) => n.status === "online"));
  const [connId, setConnId] = useState(conns[0]?.id ?? 0);
  const conn = conns.find((c) => c.id === connId);
  const nodes = (conn?.nodes ?? []).filter((n) => n.status === "online").map((n) => n.node!);
  const [node, setNode] = useState(nodes[0] ?? "");
  const [opts, setOpts] = useState<CreateOptions | null>(null);
  const [optsError, setOptsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [f, setF] = useState({
    hostname: "",
    vmid: "",
    template: "",
    storage: "",
    disk_gb: 8,
    cores: 1,
    memory: 1024,
    swap: 512,
    bridge: "vmbr0",
    static: false,
    ip: "",
    gateway: "",
    password: "",
    ssh_keys: "",
    tags: "",
    description: "",
    unprivileged: true,
    nesting: true,
    onboot: true,
    update: true,
    tools: true,
    docker: false,
    timezone: true,
    recipe_ids: [] as number[],
    create_service: true,
    service_port: "",
    group_id: "" as string,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));

  useEffect(() => {
    if (!connId || !node) return;
    setOpts(null);
    setOptsError(null);
    api
      .get<CreateOptions>(`/proxmox/${connId}/${encodeURIComponent(node)}/create-options`)
      .then((o) => {
        setOpts(o);
        setF((x) => ({
          ...x,
          template: x.template || (o.templates.find((t) => /debian-12/.test(t.name)) ?? o.templates[0])?.volid || "",
          storage: x.storage || o.storages[0]?.storage || "",
          bridge: o.bridges.includes(x.bridge) ? x.bridge : (o.bridges[0] ?? "vmbr0"),
        }));
      })
      .catch((e) => setOptsError(errMsg(e)));
  }, [connId, node]);

  const create = async () => {
    setError(null);
    const body = {
      hostname: f.hostname.trim(),
      vmid: f.vmid ? Number(f.vmid) : null,
      template: f.template,
      storage: f.storage,
      disk_gb: f.disk_gb,
      cores: f.cores,
      memory: f.memory,
      swap: f.swap,
      bridge: f.bridge,
      ip: f.static ? f.ip.trim() : "dhcp",
      gateway: f.static && f.gateway.trim() ? f.gateway.trim() : null,
      unprivileged: f.unprivileged,
      nesting: f.nesting,
      onboot: f.onboot,
      password: f.password || null,
      ssh_keys: f.ssh_keys.trim() || null,
      tags: f.tags
        .split(/[;, ]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
      description: f.description || null,
      update: f.update,
      tools: f.tools,
      docker: f.docker,
      timezone: f.timezone ? localZone() : null,
      recipe_ids: f.recipe_ids,
      create_service: f.create_service,
      service_port: f.service_port ? Number(f.service_port) : null,
      group_id: f.group_id ? Number(f.group_id) : null,
    };
    try {
      const job = await api.post<Job>(`/proxmox/${connId}/${encodeURIComponent(node)}/lxc`, body);
      setJobId(job.id);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  if (jobId)
    return (
      <Dialog title={`Creating ${f.hostname}`} onClose={onClose} wide>
        <JobProgress jobId={jobId} />
      </Dialog>
    );

  const usable = opts?.recipes.filter((r) => r.applies_to !== "qemu") ?? [];
  return (
    <Dialog title="New container" onClose={onClose} wide>
      {conns.length === 0 && <div className="error-text">No Proxmox node is online.</div>}
      {conns.length > 0 && (
        <div className="stack">
          <div className="form-grid">
            {conns.length > 1 && (
              <label className="field">
                Connection
                <select value={connId} onChange={(e) => setConnId(Number(e.target.value))}>
                  {conns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {nodes.length > 1 && (
              <label className="field">
                Node
                <select value={node} onChange={(e) => setNode(e.target.value)}>
                  {nodes.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              Hostname
              <input value={f.hostname} placeholder="paperless" onChange={(e) => set("hostname", e.target.value)} />
            </label>
            <label className="field">
              ID
              <input
                type="number"
                value={f.vmid}
                placeholder={opts ? String(opts.nextid) : ""}
                onChange={(e) => set("vmid", e.target.value)}
              />
            </label>
          </div>
          {optsError && <div className="error-text">{optsError}</div>}
          {!opts && !optsError && <Skeleton lines={3} />}
          {opts && (
            <>
              <div className="form-grid">
                <label className="field">
                  Template
                  <select value={f.template} onChange={(e) => set("template", e.target.value)}>
                    {opts.templates.length === 0 && <option value="">No templates: download one in Proxmox (local → CT Templates)</option>}
                    {opts.templates.map((t) => (
                      <option key={t.volid} value={t.volid}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Disk on
                  <select value={f.storage} onChange={(e) => set("storage", e.target.value)}>
                    {opts.storages.map((s) => (
                      <option key={s.storage} value={s.storage}>
                        {s.storage}
                        {s.avail != null ? ` (${formatBytes(s.avail)} free)` : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Disk (GB)
                  <input type="number" min={1} value={f.disk_gb} onChange={(e) => set("disk_gb", Number(e.target.value))} />
                </label>
                <label className="field">
                  Cores
                  <input type="number" min={1} value={f.cores} onChange={(e) => set("cores", Number(e.target.value))} />
                </label>
                <label className="field">
                  Memory (MiB)
                  <input type="number" min={64} step={256} value={f.memory} onChange={(e) => set("memory", Number(e.target.value))} />
                </label>
                <label className="field">
                  Swap (MiB)
                  <input type="number" min={0} step={256} value={f.swap} onChange={(e) => set("swap", Number(e.target.value))} />
                </label>
              </div>

              <div className="stack gap-6 subsection">
                <h3>Network</h3>
                <div className="form-grid">
                  <label className="field">
                    Bridge
                    <select value={f.bridge} onChange={(e) => set("bridge", e.target.value)}>
                      {opts.bridges.map((b) => (
                        <option key={b}>{b}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    Address
                    <select value={f.static ? "static" : "dhcp"} onChange={(e) => set("static", e.target.value === "static")}>
                      <option value="dhcp">DHCP</option>
                      <option value="static">Static</option>
                    </select>
                  </label>
                  {f.static && (
                    <>
                      <label className="field">
                        IP with prefix
                        <input value={f.ip} placeholder="10.0.0.40/24" onChange={(e) => set("ip", e.target.value)} />
                      </label>
                      <label className="field">
                        Gateway
                        <input value={f.gateway} placeholder="10.0.0.1" onChange={(e) => set("gateway", e.target.value)} />
                      </label>
                    </>
                  )}
                </div>
              </div>

              <div className="stack gap-6 subsection">
                <h3>Sign-in</h3>
                <div className="form-grid">
                  <label className="field">
                    Root password
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={f.password}
                      onChange={(e) => set("password", e.target.value)}
                    />
                  </label>
                  <label className="field">
                    SSH public keys (optional)
                    <textarea
                      rows={2}
                      value={f.ssh_keys}
                      placeholder="ssh-ed25519 AAAA…"
                      onChange={(e) => set("ssh_keys", e.target.value)}
                    />
                  </label>
                </div>
                <div className="row wrap gap-14">
                  <label className="check">
                    <input type="checkbox" checked={f.unprivileged} onChange={(e) => set("unprivileged", e.target.checked)} /> Unprivileged
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={f.nesting} onChange={(e) => set("nesting", e.target.checked)} /> Nesting and keyctl
                    (needed for Docker)
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={f.onboot} onChange={(e) => set("onboot", e.target.checked)} /> Start at boot
                  </label>
                </div>
              </div>

              <div className="stack gap-6 subsection">
                <h3>Set up after it starts</h3>
                <div className="row wrap gap-14">
                  <label className="check">
                    <input type="checkbox" checked={f.update} onChange={(e) => set("update", e.target.checked)} /> Install updates
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={f.tools} onChange={(e) => set("tools", e.target.checked)} /> Basic tools (curl, nano…)
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={f.timezone} onChange={(e) => set("timezone", e.target.checked)} /> Time zone{" "}
                    {localZone()}
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={f.docker}
                      onChange={(e) => {
                        set("docker", e.target.checked);
                        if (e.target.checked) set("nesting", true);
                      }}
                    />{" "}
                    Docker
                  </label>
                </div>
                {f.docker && !opts.command_access && (
                  <div className="faint fs-sm">
                    Docker in an unprivileged container also needs the AppArmor change on the host; set up command access in Settings →
                    Proxmox so the hub can do it, or add <code>lxc.apparmor.profile: unconfined</code> yourself.
                  </div>
                )}
                {usable.length > 0 && (
                  <div className="stack gap-6">
                    <div className="subtle fs-md">Then run these recipes:</div>
                    <div className="row wrap gap-14">
                      {usable.map((r) => (
                        <label key={r.id} className="check" title={r.needs.length ? `Needs: ${r.needs.join(", ")}` : undefined}>
                          <input
                            type="checkbox"
                            disabled={r.needs.length > 0}
                            checked={f.recipe_ids.includes(r.id)}
                            onChange={() =>
                              set(
                                "recipe_ids",
                                f.recipe_ids.includes(r.id) ? f.recipe_ids.filter((x) => x !== r.id) : [...f.recipe_ids, r.id],
                              )
                            }
                          />{" "}
                          {r.name}
                          {r.needs.length > 0 ? " (needs values)" : ""}
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="stack gap-6 subsection">
                <label className="check">
                  <input type="checkbox" checked={f.create_service} onChange={(e) => set("create_service", e.target.checked)} />
                  <strong>Add a service page for it</strong>
                </label>
                {f.create_service && (
                  <div className="form-grid">
                    <label className="field">
                      Web UI port (optional)
                      <input
                        type="number"
                        value={f.service_port}
                        placeholder="8000"
                        onChange={(e) => set("service_port", e.target.value)}
                      />
                    </label>
                    <label className="field">
                      Group
                      <select value={f.group_id} onChange={(e) => set("group_id", e.target.value)}>
                        <option value="">First group</option>
                        {(dash?.groups ?? []).map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                <div className="form-grid">
                  <label className="field">
                    Tags
                    <input value={f.tags} placeholder="docker, media" onChange={(e) => set("tags", e.target.value)} />
                  </label>
                  <label className="field">
                    Notes
                    <input value={f.description} onChange={(e) => set("description", e.target.value)} />
                  </label>
                </div>
              </div>
            </>
          )}
          {error && <div className="error-text">{error}</div>}
          <div className="row end">
            <button onClick={onClose}>Cancel</button>
            <button
              className="primary"
              disabled={!opts || !f.hostname.trim() || !f.template || !f.storage || (!f.password && !f.ssh_keys.trim())}
              onClick={create}
            >
              Create container
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

const SAMPLE = `services:
  app:
    image: nginx:alpine
    ports:
      - "8080:80"
    restart: unless-stopped
`;

/** Guest page → Deploy compose stack: writes /opt/stacks/<name>/compose.yaml and starts it. */
export function DeployStackDialog({ link, guestName, onClose }: { link: ProxmoxLink; guestName: string; onClose: () => void }) {
  const { data: dash } = useServices();
  const [f, setF] = useState({
    name: "",
    compose: SAMPLE,
    env: "",
    create_service: true,
    service_name: "",
    service_port: "",
    group_id: "",
  });
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const deploy = async () => {
    setError(null);
    try {
      const job = await api.post<Job>("/proxmox/stacks", {
        connection_id: link.connection_id,
        node: link.node,
        kind: link.kind,
        vmid: link.vmid,
        guest_name: guestName,
        name: f.name.trim(),
        compose: f.compose,
        env: f.env,
        create_service: f.create_service,
        service_name: f.service_name.trim() || null,
        service_port: f.service_port ? Number(f.service_port) : null,
        group_id: f.group_id ? Number(f.group_id) : null,
      });
      setJobId(job.id);
    } catch (e) {
      setError(errMsg(e));
    }
  };
  if (jobId)
    return (
      <Dialog title={`Deploying ${f.name}`} onClose={onClose} wide>
        <JobProgress jobId={jobId} />
      </Dialog>
    );
  return (
    <Dialog title={`Deploy a compose stack to ${guestName}`} onClose={onClose} wide>
      <div className="stack">
        <div className="subtle fs-md">
          The hub writes the files to <code>/opt/stacks/{f.name || "<name>"}/</code>, installs Docker if it&rsquo;s missing, and runs{" "}
          <code>docker compose up -d</code>. The compose file is saved as a doc on the service.
        </div>
        <label className="field">
          Stack name
          <input value={f.name} placeholder="paperless" onChange={(e) => set("name", e.target.value.toLowerCase())} />
        </label>
        <label className="field">
          compose.yaml
          <textarea className="mono" rows={12} value={f.compose} onChange={(e) => set("compose", e.target.value)} spellCheck={false} />
        </label>
        <label className="field">
          .env (optional)
          <textarea
            className="mono"
            rows={3}
            value={f.env}
            placeholder="TZ=America/Boise"
            onChange={(e) => set("env", e.target.value)}
            spellCheck={false}
          />
        </label>
        <label className="check">
          <input type="checkbox" checked={f.create_service} onChange={(e) => set("create_service", e.target.checked)} /> Add a service page
          for it
        </label>
        {f.create_service && (
          <div className="form-grid">
            <label className="field">
              Service name
              <input value={f.service_name} placeholder={f.name || "Paperless"} onChange={(e) => set("service_name", e.target.value)} />
            </label>
            <label className="field">
              Web UI port
              <input
                type="number"
                value={f.service_port}
                placeholder="from the compose file"
                onChange={(e) => set("service_port", e.target.value)}
              />
            </label>
            <label className="field">
              Group
              <select value={f.group_id} onChange={(e) => set("group_id", e.target.value)}>
                <option value="">First group</option>
                {(dash?.groups ?? []).map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary"
            disabled={!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(f.name.trim()) || f.compose.trim().length < 10}
            onClick={deploy}
          >
            Deploy
          </button>
        </div>
      </div>
    </Dialog>
  );
}
