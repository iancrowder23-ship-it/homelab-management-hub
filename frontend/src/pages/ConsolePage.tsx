import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, Maximize2, RotateCcw } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

/** Full-page xterm.js console, proxied by the hub to Proxmox's termproxy. */
export default function ConsolePage() {
  const { conn, node, kind, vmid } = useParams();
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"connecting" | "open" | "closed">("connecting");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      theme: { background: "#00000000", foreground: "#f5f5f7" },
      allowTransparency: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current!);
    fit.fit();
    term.focus();

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/proxmox/${conn}/${node}/${kind}/${vmid}/console`);
    ws.binaryType = "arraybuffer";
    setState("connecting");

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
    ro.observe(hostRef.current!);

    return () => {
      ro.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      ws.close();
      term.dispose();
    };
  }, [conn, node, kind, vmid, attempt]);

  const label = kind === "node" ? `Node shell · ${node}` : `${kind === "lxc" ? "Container" : "VM"} ${vmid} · ${node}`;

  return (
    <div>
      <div className="page-head">
        <Link className="btn ghost" to="/proxmox"><ArrowLeft /> Proxmox</Link>
        <h2>{label}</h2>
        <span className="pill">{state}</span>
        <div className="grow" />
        {state === "closed" && <button onClick={() => setAttempt((a) => a + 1)}><RotateCcw /> Reconnect</button>}
        <button className="icon" title="Fullscreen" onClick={() => hostRef.current?.parentElement?.requestFullscreen()}><Maximize2 /></button>
      </div>
      <div className="console-wrap"><div ref={hostRef} style={{ height: "100%" }} /></div>
      {kind === "qemu" && <p className="faint" style={{ fontSize: 12 }}>VMs need a serial console (serial0: socket and console=ttyS0 in the guest) for the text console to work.</p>}
    </div>
  );
}
