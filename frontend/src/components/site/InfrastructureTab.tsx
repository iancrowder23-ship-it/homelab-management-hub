import { useState } from "react";
import { Link } from "react-router-dom";
import { Copy, Server } from "lucide-react";
import { servicePath, type Service } from "../../lib/api";
import { Empty } from "../common";
import GuestPanel from "../GuestPanel";
import Containers from "../Containers";
import Snapshots from "../Snapshots";
import { GuestBackups } from "../ProxmoxViews";
import { copyText } from "../VaultPanel";

function CopyLine({ value, onCopied }: { value: string; onCopied: () => void }) {
  return (
    <div className="copy-line">
      <code>{value}</code>
      <button className="ghost icon" title="Copy" aria-label={`Copy ${value}`} onClick={() => copyText(value).then(onCopied)}><Copy /></button>
    </div>
  );
}

const KIND_LABEL = { runs_on: "Runs on", depends_on: "Depends on" } as const;

/** The linked Proxmox guest, its backups, how to reach the service, and its dependencies. */
export default function InfrastructureTab({ service, editor }: { service: Service; editor: boolean }) {
  const [flash, setFlash] = useState(false);
  const copied = () => { setFlash(true); setTimeout(() => setFlash(false), 1400); };
  const hasConnection = service.host || service.ip || service.mac || (service.ports?.length ?? 0) > 0 || (service.commands?.length ?? 0) > 0;
  const deps = service.dependencies;
  const dependents = service.dependents ?? [];

  return (
    <div className="grid-2">
      <div>
        {service.proxmox ? (
          <>
            <GuestPanel link={service.proxmox} />
            <Snapshots link={service.proxmox} />
            <GuestBackups link={service.proxmox} />
          </>
        ) : (
          <div className="glass panel">
            <Empty icon={<Server />}>
              Not linked to a Proxmox guest.{" "}
              {editor ? <>Link one in <Link to={servicePath(service.slug, "settings")}>Settings</Link> to see its status, power controls and backups here.</> : ""}
            </Empty>
          </div>
        )}
        {service.widgets.some((w) => w.type === "docker" || w.type === "portainer_containers") && <Containers serviceId={service.id} />}
      </div>
      <div>
        <div className="glass panel">
          <div className="panel-head"><h3>Connection</h3></div>
          {!hasConnection && <div className="subtle">No host, ports or commands recorded{editor ? <>. Add them in <Link to={servicePath(service.slug, "settings")}>Settings</Link>.</> : "."}</div>}
          <div className="stack" style={{ gap: 10 }}>
            {service.host && <div><div className="faint" style={{ fontSize: 12 }}>Host</div><CopyLine value={service.host} onCopied={copied} /></div>}
            {service.ip && <div><div className="faint" style={{ fontSize: 12 }}>IP</div><CopyLine value={service.ip} onCopied={copied} /></div>}
            {service.mac && <div><div className="faint" style={{ fontSize: 12 }}>MAC (Wake-on-LAN)</div><CopyLine value={service.mac} onCopied={copied} /></div>}
            {(service.ports?.length ?? 0) > 0 && (
              <div>
                <div className="faint" style={{ fontSize: 12, marginBottom: 4 }}>Ports</div>
                <div className="row" style={{ flexWrap: "wrap" }}>
                  {service.ports!.map((p, i) => <span key={i} className="pill">{p.port}/{p.protocol}{p.label ? ` · ${p.label}` : ""}</span>)}
                </div>
              </div>
            )}
            {service.commands?.map((c, i) => (
              <div key={i}><div className="faint" style={{ fontSize: 12 }}>{c.label}</div><CopyLine value={c.command} onCopied={copied} /></div>
            ))}
          </div>
        </div>

        <div className="glass panel">
          <div className="panel-head"><h3>Dependencies</h3></div>
          {deps.length === 0 && dependents.length === 0 && <div className="subtle">None recorded.</div>}
          <dl className="kv">
            {deps.map((d) => (
              <span key={`d${d.id}`} style={{ display: "contents" }}>
                <dt>{KIND_LABEL[d.kind]}</dt>
                <dd>{d.slug ? <Link to={servicePath(d.slug)}>{d.name}</Link> : d.name}</dd>
              </span>
            ))}
            {dependents.map((d) => (
              <span key={`u${d.id}`} style={{ display: "contents" }}>
                <dt>{d.kind === "runs_on" ? "Hosts" : "Used by"}</dt>
                <dd><Link to={servicePath(d.slug)}>{d.name}</Link></dd>
              </span>
            ))}
          </dl>
        </div>
      </div>
      {flash && <div className="toast glass">Copied</div>}
    </div>
  );
}
