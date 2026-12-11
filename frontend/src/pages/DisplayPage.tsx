import { useCallback, useEffect, useState } from "react";
import { MonitorSmartphone } from "lucide-react";
import type { Service } from "../lib/api";
import type { TimeFormat } from "../lib/look";
import { BoardView } from "./StatusBoard";
import { usePageTitle } from "../lib/title";

interface Board {
  display: { id: number; name: string };
  services: Service[];
  appearance: { title?: string; look?: { time_format?: TimeFormat } };
}

type State =
  | { kind: "loading" }
  | { kind: "pairing"; code: string; poll: string; until: number }
  | { kind: "board"; board: Board }
  | { kind: "error"; message: string };

// Plain fetch, not lib/api: this page runs without a signed-in user, so a 401 here must not
// send the app to the sign-in screen.
async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
  const res = await fetch(`/api/display${path}`, {
    method,
    credentials: "same-origin",
    headers: { "X-Requested-With": "homelab-hub", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: res.ok ? ((await res.json()) as T) : null };
}

/**
 * /display: a wall tablet without an account. Unpaired, it shows a code that an admin approves
 * in Settings → Users (with their password and 2FA); paired, it shows the status board only.
 */
export default function DisplayPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  usePageTitle("Wall display");

  const startPairing = useCallback(async () => {
    try {
      const r = await call<{ code: string; poll: string; expires_in: number }>("POST", "/pair/start", {});
      if (r.data) setState({ kind: "pairing", code: r.data.code, poll: r.data.poll, until: Date.now() + r.data.expires_in * 1000 });
      else
        setState({
          kind: "error",
          message: r.status === 429 ? "Too many tries. Wait a few minutes, then reload." : "The hub didn't answer.",
        });
    } catch {
      setState({ kind: "error", message: "Can't reach the hub." });
    }
  }, []);

  const loadBoard = useCallback(async () => {
    try {
      const r = await call<Board>("GET", "/board");
      if (r.data) setState({ kind: "board", board: r.data });
      else if (r.status === 401) setState((s) => (s.kind === "pairing" ? s : { kind: "loading" }));
      return r.status;
    } catch {
      return 0; // keep showing the last board while the hub is unreachable
    }
  }, []);

  // First load: paired already, or start pairing.
  useEffect(() => {
    loadBoard().then((status) => {
      if (status === 401) startPairing();
    });
  }, [loadBoard, startPairing]);

  // While pairing: ask every 3 seconds whether an admin approved the code; show a new code when it expires.
  useEffect(() => {
    if (state.kind !== "pairing") return;
    const t = setInterval(async () => {
      if (Date.now() > state.until) return startPairing();
      const r = await call<{ paired: boolean }>("POST", "/pair/poll", { code: state.code, poll: state.poll }).catch(() => null);
      if (r?.status === 404) startPairing();
      if (r?.data?.paired) loadBoard();
    }, 3000);
    return () => clearInterval(t);
  }, [state, startPairing, loadBoard]);

  // While showing the board: refresh every 20 seconds; if the display was removed, pair again.
  useEffect(() => {
    if (state.kind !== "board") return;
    const t = setInterval(async () => {
      if ((await loadBoard()) === 401) startPairing();
    }, 20000);
    return () => clearInterval(t);
  }, [state.kind, loadBoard, startPairing]);

  if (state.kind === "board")
    return (
      <BoardView
        services={state.board.services}
        loading={false}
        title={state.board.appearance.title || "Homelab Hub"}
        timeFormat={state.board.appearance.look?.time_format ?? "auto"}
      />
    );

  return (
    <div className="display-screen">
      <div className="glass panel stack">
        <MonitorSmartphone size={40} className="center-self" />
        <h1>Wall display</h1>
        {state.kind === "loading" && <div className="subtle">Connecting to the hub…</div>}
        {state.kind === "error" && <div className="error-text">{state.message}</div>}
        {state.kind === "pairing" && (
          <>
            <div className="subtle">
              To show the status board on this screen, an admin opens Settings → Users → Wall displays and enters:
            </div>
            <div className="pair-code" aria-live="polite">
              {state.code}
            </div>
            <div className="faint fs-sm">The code changes every ten minutes. This screen will only ever see service names and states.</div>
          </>
        )}
      </div>
    </div>
  );
}
