import { useEffect, useState } from "react";
import { CheckCircle2, ShieldCheck } from "lucide-react";
import { api, type CommandAccess, type PveConnection } from "../lib/api";
import { errMsg } from "../lib/hooks";
import { CodeBlock } from "./CodeBlock";
import { Dialog, useConfirm } from "../ui";

interface TestResult {
  ok: boolean;
  error?: string;
  helper_version?: number;
  helper_current?: boolean;
  pve?: string | null;
  host_key_fingerprint?: string | null;
}

/** Settings › Proxmox › Command access: how recipes reach this host's containers. */
export function CommandAccessDialog({ conn, onClose }: { conn: PveConnection; onClose: () => void }) {
  const confirm = useConfirm();
  const [access, setAccess] = useState<CommandAccess | null>(null);
  const [f, setF] = useState({ host: "", port: 22, user: "root", enabled: true });
  const [test, setTest] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRemove, setShowRemove] = useState(false);

  useEffect(() => {
    api
      .get<CommandAccess>(`/command-access/${conn.id}`)
      .then((a) => {
        setAccess(a);
        setF({ host: a.host ?? "", port: a.port, user: a.user, enabled: a.enabled || !a.host_key_fingerprint });
      })
      .catch((e) => setError(errMsg(e)));
  }, [conn.id]);

  const saveAndTest = async () => {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      setAccess(await api.put<CommandAccess>(`/command-access/${conn.id}`, { ...f, host: f.host.trim() || null }));
      if (f.enabled) {
        const t = await api.post<TestResult>(`/command-access/${conn.id}/test`);
        setTest(t);
        if (t.ok) setAccess(await api.get<CommandAccess>(`/command-access/${conn.id}`));
      }
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const forget = async () => {
    const ok = await confirm({
      title: "Forget the host key?",
      message:
        "Do this only if you reinstalled the Proxmox host. The hub trusts whatever key the host shows on the next connection, so test straight away on your own network.",
      confirmLabel: "Forget host key",
    });
    if (!ok) return;
    try {
      setAccess(await api.post<CommandAccess>(`/command-access/${conn.id}/forget-host-key`));
      setTest(null);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title={`Command access · ${conn.name}`} onClose={onClose} wide>
      {!access ? (
        <div className="faint">{error ?? "Loading…"}</div>
      ) : (
        <div className="stack">
          <p className="subtle mt-0 fs-ui">
            Recipes run commands inside containers. Proxmox's API can't do that, so the hub signs in to the host over SSH with its own key.
            The key is locked down: it can only run a small helper that starts a script inside one container, reads its config, or turns on
            Docker or Tailscale support. It can't open a shell on the host. VMs don't need this; they use the QEMU guest agent.
          </p>

          <div className="section-label">1. Paste this into the host's shell</div>
          <div className="field-help mt-0">
            In Proxmox: Datacenter › your node › Shell. Safe to paste again later, for example after a hub update changes the helper. On a
            cluster, the key is shared by every node, but paste on each node so it has the helper.
          </div>
          <CodeBlock className="tall">{access.install_script}</CodeBlock>

          <div className="section-label">2. Where to connect</div>
          <div className="form-grid">
            <label className="field">
              Host
              <input value={f.host} placeholder={access.default_host ?? ""} onChange={(e) => setF({ ...f, host: e.target.value })} />
              <span className="field-help">Leave empty to use the API's host.</span>
            </label>
            <label className="field">
              Port
              <input type="number" min={1} max={65535} value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} />
            </label>
            <label className="field">
              User
              <input value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} />
              <span className="field-help">root, which pct needs.</span>
            </label>
            <label className="check full">
              <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Let recipes run on
              this host's containers
            </label>
          </div>

          {access.host_key_fingerprint && (
            <div className="row fs-md">
              <ShieldCheck />
              <span className="subtle">
                Host key pinned: <code>{access.host_key_fingerprint}</code>
              </span>
              <div className="grow" />
              <button className="link" onClick={forget}>
                Forget host key
              </button>
            </div>
          )}
          {test?.ok && (
            <div className="callout good">
              <CheckCircle2 /> Connected. Helper version {test.helper_version}
              {test.helper_current ? "" : " is older than this hub's: paste the commands again"}
              {test.pve ? ` · ${test.pve}` : ""}.
            </div>
          )}
          {test && !test.ok && <div className="error-text">{test.error}</div>}
          {error && <div className="error-text">{error}</div>}

          <div className="row">
            <button className="link" onClick={() => setShowRemove((x) => !x)}>
              {showRemove ? "Hide" : "How to remove access"}
            </button>
            <div className="grow" />
            <button onClick={onClose}>Close</button>
            <button className="primary" disabled={busy} onClick={saveAndTest}>
              {f.enabled ? "Save and test" : "Save"}
            </button>
          </div>
          {showRemove && (
            <>
              <div className="field-help mt-0">Paste this into the host's shell to remove the hub's key and helper.</div>
              <CodeBlock>{access.uninstall_script}</CodeBlock>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
