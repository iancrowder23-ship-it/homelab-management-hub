import { Link } from "react-router-dom";
import { Copy, Server } from "lucide-react";
import { isAdmin, servicePath, type Service } from "../../lib/api";
import { useAuth } from "../../auth";
import GuestPanel from "../GuestPanel";
import Containers from "../Containers";
import Snapshots from "../Snapshots";
import { GuestBackups } from "../ProxmoxViews";
import { GuestRecipes } from "../Recipes";
import { copyText } from "../VaultPanel";
import { EmptyState, useToast } from "../../ui";

function CopyLine({ value, onCopied }: { value: string; onCopied: () => void }) {
  return (
    <div className="copy-line">
      <code>{value}</code>
      <button className="ghost icon" title="Copy" aria-label={`Copy ${value}`} onClick={() => copyText(value).then(onCopied)}>
        <Copy />
      </button>
    </div>
  );
}

const KIND_LABEL = { runs_on: "Runs on", depends_on: "Depends on" } as const;

/** The linked Proxmox guest, its backups, how to reach the service, and its dependencies. */
export default function InfrastructureTab({ service, editor }: { service: Service; editor: boolean }) {
  const toast = useToast();
  const { user } = useAuth();
  const copied = () => toast.success("Copied");
  const hasConnection =
    service.host || service.ip || service.mac || (service.ports?.length ?? 0) > 0 || (service.commands?.length ?? 0) > 0;
  const deps = service.dependencies;
  const dependents = service.dependents ?? [];

  return (
    <div className="grid-2">
      <div>
        {service.proxmox ? (
          <>
            <GuestPanel link={service.proxmox} />
            {isAdmin(user) && <GuestRecipes target={{ ...service.proxmox, name: service.name }} />}
            <Snapshots link={service.proxmox} />
            <GuestBackups link={service.proxmox} />
          </>
        ) : (
          <div className="glass panel">
            <EmptyState icon={<Server />}>
              Not linked to a Proxmox guest.{" "}
              {editor ? (
                <>
                  Link one in <Link to={servicePath(service.slug, "settings")}>Settings</Link> to see its status, power controls and backups
                  here.
                </>
              ) : (
                ""
              )}
            </EmptyState>
          </div>
        )}
        {service.widgets.some((w) => w.type === "docker" || w.type === "portainer_containers") && <Containers serviceId={service.id} />}
      </div>
      <div>
        <div className="glass panel">
          <div className="panel-head">
            <h3>Connection</h3>
          </div>
          {!hasConnection && (
            <div className="subtle">
              No host, ports or commands recorded
              {editor ? (
                <>
                  . Add them in <Link to={servicePath(service.slug, "settings")}>Settings</Link>.
                </>
              ) : (
                "."
              )}
            </div>
          )}
          <div className="stack gap-10">
            {service.host && (
              <div>
                <div className="faint fs-sm">Host</div>
                <CopyLine value={service.host} onCopied={copied} />
              </div>
            )}
            {service.ip && (
              <div>
                <div className="faint fs-sm">IP</div>
                <CopyLine value={service.ip} onCopied={copied} />
              </div>
            )}
            {service.mac && (
              <div>
                <div className="faint fs-sm">MAC (Wake-on-LAN)</div>
                <CopyLine value={service.mac} onCopied={copied} />
              </div>
            )}
            {(service.ports?.length ?? 0) > 0 && (
              <div>
                <div className="faint fs-sm mb-4">Ports</div>
                <div className="row wrap">
                  {service.ports!.map((p, i) => (
                    <span key={i} className="pill">
                      {p.port}/{p.protocol}
                      {p.label ? ` · ${p.label}` : ""}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {service.commands?.map((c, i) => (
              <div key={i}>
                <div className="faint fs-sm">{c.label}</div>
                <CopyLine value={c.command} onCopied={copied} />
              </div>
            ))}
          </div>
        </div>

        <div className="glass panel">
          <div className="panel-head">
            <h3>Dependencies</h3>
          </div>
          {deps.length === 0 && dependents.length === 0 && <div className="subtle">None recorded.</div>}
          <dl className="kv">
            {deps.map((d) => (
              <span className="contents" key={`d${d.id}`}>
                <dt>{KIND_LABEL[d.kind]}</dt>
                <dd>{d.slug ? <Link to={servicePath(d.slug)}>{d.name}</Link> : d.name}</dd>
              </span>
            ))}
            {dependents.map((d) => (
              <span className="contents" key={`u${d.id}`}>
                <dt>{d.kind === "runs_on" ? "Hosts" : "Used by"}</dt>
                <dd>
                  <Link to={servicePath(d.slug)}>{d.name}</Link>
                </dd>
              </span>
            ))}
          </dl>
        </div>
      </div>
    </div>
  );
}
