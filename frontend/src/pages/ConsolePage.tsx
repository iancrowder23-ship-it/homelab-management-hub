import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { Keyboard, Maximize2, RotateCcw } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { api, guestPath, servicePath } from "../lib/api";
import { useServices } from "../lib/services";
import { Breadcrumbs, type Crumb } from "../components/common";
import { Tabs } from "../ui";
import { usePageTitle } from "../lib/title";

type State = "connecting" | "open" | "closed";
type Mode = "display" | "serial";

const wsBase = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/proxmox`;

/** Console page: noVNC display for VMs (default) or the xterm.js text console via termproxy. */
export default function ConsolePage() {
  const { conn, node, kind, vmid } = useParams();
  const [params, setParams] = useSearchParams();
  const mode: Mode = kind === "qemu" && params.get("mode") !== "serial" ? "display" : "serial";
  const hostRef = useRef<HTMLDivElement>(null);
  const ctlRef = useRef<{ ctrlAltDel?: () => void }>({});
  const [state, setState] = useState<State>("connecting");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setError("");
    setState("connecting");
    const props = { host: hostRef.current!, conn: conn!, node: node!, kind: kind!, vmid: vmid!, setState, setError, ctl: ctlRef.current };
    const stop = mode === "display" ? startVnc(props) : startSerial(props);
    return stop;
  }, [conn, node, kind, vmid, attempt, mode]);

  const label = kind === "node" ? `Node shell · ${node}` : `${kind === "lxc" ? "Container" : "VM"} ${vmid} · ${node}`;
  // Breadcrumbs lead back through the linked service when there is one, otherwise to Proxmox.
  const { data } = useServices();
  const svc = data?.services.find((s) => s.proxmox?.connection_id === Number(conn) && s.proxmox.vmid === Number(vmid) && kind !== "node");
  const crumbs: Crumb[] = svc
    ? [{ label: "Services", to: "/services" }, { label: svc.name, to: servicePath(svc.slug) }, { label: "Console" }]
    : kind === "node"
      ? [{ label: "Proxmox", to: "/proxmox" }, { label: `${node} shell` }]
      : [
          { label: "Proxmox", to: "/proxmox" },
          { label: label, to: guestPath({ connection_id: Number(conn), node: node!, kind: kind!, vmid: Number(vmid) }) },
          { label: "Console" },
        ];
  usePageTitle("Console", svc?.name ?? label);
  const setMode = (m: Mode) => setParams(m === "serial" ? { mode: "serial" } : {}, { replace: true });

  return (
    <div>
      <Breadcrumbs items={crumbs} />
      <div className="page-head">
        <h2>{label}</h2>
        <span className="pill">{state}</span>
        {kind === "qemu" && (
          <Tabs
            label="Console type"
            className="inline"
            value={mode}
            onChange={setMode}
            items={[
              { id: "display", label: "Display" },
              { id: "serial", label: "Serial" },
            ]}
          />
        )}
        <div className="grow" />
        {mode === "display" && state === "open" && (
          <button onClick={() => ctlRef.current.ctrlAltDel?.()}>
            <Keyboard /> Ctrl+Alt+Del
          </button>
        )}
        {state === "closed" && (
          <button onClick={() => setAttempt((a) => a + 1)}>
            <RotateCcw /> Reconnect
          </button>
        )}
        <button
          className="icon"
          aria-label="Fullscreen"
          data-tip="Fullscreen"
          onClick={() => hostRef.current?.parentElement?.requestFullscreen()}
        >
          <Maximize2 />
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
      <div className={`console-wrap${mode === "display" ? " vnc" : ""}`}>
        {/* Keyed so switching mode gives each console a fresh element. */}
        <div key={`${mode}-${attempt}`} ref={hostRef} className="fill-height" />
      </div>
      {mode === "serial" && kind === "qemu" && (
        <p className="faint fs-sm">The serial console needs serial0: socket on the VM and console=ttyS0 in the guest.</p>
      )}
    </div>
  );
}

interface StartProps {
  host: HTMLDivElement;
  conn: string;
  node: string;
  kind: string;
  vmid: string;
  setState: (s: State) => void;
  setError: (e: string) => void;
  ctl: { ctrlAltDel?: () => void };
}

function startVnc({ host, conn, node, kind, vmid, setState, setError, ctl }: StartProps) {
  let rfb: import("@novnc/novnc").default | null = null;
  let cancelled = false;
  (async () => {
    try {
      // noVNC is only needed here, so load it on demand.
      const [{ default: RFB }, session] = await Promise.all([
        import("@novnc/novnc"),
        api.post<{ session: string; password: string }>(`/proxmox/${conn}/${node}/${kind}/${vmid}/vnc`),
      ]);
      if (cancelled) return;
      rfb = new RFB(host, `${wsBase()}/vnc/${session.session}`, {
        credentials: { password: session.password },
        wsProtocols: ["binary"],
      });
      rfb.scaleViewport = true;
      rfb.background = "transparent";
      rfb.addEventListener("connect", () => {
        setState("open");
        rfb?.focus();
      });
      rfb.addEventListener("disconnect", (e) => {
        setState("closed");
        if (!(e as CustomEvent).detail?.clean) setError("The display connection closed unexpectedly. Is the VM running?");
      });
      rfb.addEventListener("securityfailure", (e) => setError(`VNC authentication failed: ${(e as CustomEvent).detail?.reason ?? ""}`));
      ctl.ctrlAltDel = () => rfb?.sendCtrlAltDel();
    } catch (e) {
      if (cancelled) return;
      setState("closed");
      setError(e instanceof Error ? e.message : String(e));
    }
  })();
  return () => {
    cancelled = true;
    ctl.ctrlAltDel = undefined;
    rfb?.disconnect();
  };
}

function startSerial({ host, conn, node, kind, vmid, setState }: StartProps) {
  const term = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    theme: { background: "#00000000", foreground: "#f5f5f7" },
    allowTransparency: true,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  fit.fit();
  term.focus();

  const ws = new WebSocket(`${wsBase()}/${conn}/${node}/${kind}/${vmid}/console`);
  ws.binaryType = "arraybuffer";

  const sendResize = () => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  };
  ws.onopen = () => {
    setState("open");
    // Give the upstream handshake a moment before the first resize.
    setTimeout(sendResize, 300);
  };
  ws.onmessage = (e) => term.write(typeof e.data === "string" ? e.data : new Uint8Array(e.data));
  ws.onclose = (e) => {
    setState("closed");
    term.write(`\r\n\x1b[90m[disconnected${e.code === 4403 ? ": admin role required" : ""}]\x1b[0m\r\n`);
  };

  const dataSub = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "data", data: d })));
  const resizeSub = term.onResize(sendResize);
  const ro = new ResizeObserver(() => fit.fit());
  ro.observe(host);

  return () => {
    ro.disconnect();
    dataSub.dispose();
    resizeSub.dispose();
    ws.close();
    term.dispose();
  };
}
