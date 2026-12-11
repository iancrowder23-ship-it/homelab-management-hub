import { useState } from "react";
import { CalendarClock, Download, Play, Trash2, Upload } from "lucide-react";
import { api, type BackupSchedule, type BackupScheduleInfo } from "../../lib/api";
import { formatBytes, timeAgo } from "../../lib/format";
import { useAuth } from "../../auth";
import { errMsg, usePoll } from "../../components/common";
import { Dialog, ConfirmDialog, useConfirm, TimeAgo, DateTime, ErrorState, Skeleton } from "../../ui";

interface Inspect {
  created_at: string | null;
  schema: string;
  users: number;
  services: number;
  vault_items: number;
  monitors: number;
  needs_recovery_key: boolean;
}

function Reauth({
  value,
  onChange,
}: {
  value: { password: string; code: string };
  onChange: (v: { password: string; code: string }) => void;
}) {
  return (
    <>
      <label className="field">
        Your password
        <input
          type="password"
          autoComplete="current-password"
          value={value.password}
          onChange={(e) => onChange({ ...value, password: e.target.value })}
        />
      </label>
      <label className="field">
        Current 2FA code
        <input
          inputMode="numeric"
          maxLength={6}
          value={value.code}
          onChange={(e) => onChange({ ...value, code: e.target.value.replace(/\D/g, "") })}
        />
      </label>
    </>
  );
}

const ready = (r: { password: string; code: string }) => !!r.password && r.code.length === 6;

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export default function BackupSettings() {
  const confirm = useConfirm();
  const { refresh } = useAuth();
  const [dl, setDl] = useState({ password: "", code: "", include_history: false });
  const [dlMsg, setDlMsg] = useState<string | null>(null);
  const [file, setFile] = useState<{ name: string; b64: string; info: Inspect } | null>(null);
  const [rs, setRs] = useState({ password: "", code: "", recovery_key: "" });
  const [rsMsg, setRsMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const download = async () => {
    setDlMsg(null);
    setBusy(true);
    try {
      await api.download("/backup", dl);
      setDl({ ...dl, password: "", code: "" });
      setDlMsg("Backup downloaded.");
    } catch (e) {
      setDlMsg(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const pick = async (f: File | undefined) => {
    setFile(null);
    setRsMsg(null);
    if (!f) return;
    try {
      const b64 = await toBase64(f);
      const info = await api.post<Inspect>("/backup/inspect", { backup: b64 });
      setFile({ name: f.name, b64, info });
    } catch (e) {
      setRsMsg({ ok: false, text: errMsg(e) });
    }
  };

  const restore = async () => {
    if (
      !file ||
      !(await confirm({
        title: "Restore this backup?",
        message: "Everything in the hub (users, services, docs, vault, widgets, monitors, settings) is replaced with the backup.",
        confirmLabel: "Replace everything",
      }))
    )
      return;
    setRsMsg(null);
    setBusy(true);
    try {
      const r = await api.post<{ signed_in: boolean }>("/backup/restore", {
        password: rs.password,
        code: rs.code,
        backup: file.b64,
        recovery_key: rs.recovery_key || null,
      });
      setRs({ password: "", code: "", recovery_key: "" });
      setFile(null);
      setRsMsg({ ok: true, text: r.signed_in ? "Restored. Reloading…" : "Restored. Sign in with an account from the backup." });
      setTimeout(() => (r.signed_in ? location.reload() : refresh()), 1200);
    } catch (e) {
      setRsMsg({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <ScheduledBackups />
      <div className="glass panel">
        <h3 className="mb-6">Download a backup</h3>
        <div className="subtle fs-ui mb-12">
          Everything in the hub as one file. Secrets stay encrypted: restoring them needs the recovery key that is active now, so keep the
          two together.
        </div>
        <div className="form-grid">
          <Reauth value={dl} onChange={(v) => setDl({ ...dl, ...v })} />
          <label className="check full">
            <input type="checkbox" checked={dl.include_history} onChange={(e) => setDl({ ...dl, include_history: e.target.checked })} />{" "}
            Include monitor history (last 7 days)
          </label>
        </div>
        <div className="row mt-12">
          <button className="primary" disabled={busy || !ready(dl)} onClick={download}>
            <Download /> Download backup
          </button>
          {dlMsg && <span className="subtle">{dlMsg}</span>}
        </div>
      </div>

      <div className="glass panel">
        <h3 className="mb-6">Restore</h3>
        <div className="subtle fs-ui mb-12">Replaces all hub data with the backup. Docker volumes and Proxmox are not touched.</div>
        <label className="btn self-start">
          <Upload /> Choose backup file…
          <input
            className="hidden"
            type="file"
            accept=".gz,.json,application/gzip,application/json"
            onChange={(e) => pick(e.target.files?.[0])}
          />
        </label>
        {file && (
          <div className="stack mt-14">
            <div className="subtle fs-ui">
              <strong>{file.name}</strong> · made {file.info.created_at ? <DateTime iso={file.info.created_at} /> : "at an unknown time"} ·{" "}
              {file.info.users} users, {file.info.services} services, {file.info.vault_items} vault items, {file.info.monitors} monitors
            </div>
            <div className="form-grid">
              {file.info.needs_recovery_key && (
                <label className="field full">
                  Recovery key of that backup
                  <input
                    value={rs.recovery_key}
                    onChange={(e) => setRs({ ...rs, recovery_key: e.target.value.trim() })}
                    placeholder="44 characters"
                  />
                  <span className="field-help">
                    It was made with a different recovery key (another server, or before a key rotation). Its secrets are re-encrypted with
                    the current key.
                  </span>
                </label>
              )}
              <Reauth value={rs} onChange={(v) => setRs({ ...rs, ...v })} />
            </div>
            <div>
              <button
                className="danger"
                disabled={busy || !ready(rs) || (file.info.needs_recovery_key && !rs.recovery_key)}
                onClick={restore}
              >
                Restore this backup
              </button>
            </div>
          </div>
        )}
        {rsMsg && <div className={`${rsMsg.ok ? "subtle" : "error-text"} mt-12`}>{rsMsg.text}</div>}
      </div>
    </div>
  );
}

// --- scheduled backups ---------------------------------------------------------------------

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const MOUNT_EXAMPLE = `  api:
    volumes:
      - secrets:/secrets
      - /mnt/nas/hub-backups:/backups`;

/** Daily or weekly backups written to a folder mounted into the hub (a NAS share, say). */
function ScheduledBackups() {
  const [info, setInfo] = useState<BackupScheduleInfo | null>(null);
  const [f, setF] = useState<BackupSchedule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [download, setDownload] = useState<string | null>(null);
  const [remove, setRemove] = useState<string | null>(null);

  const apply = (r: BackupScheduleInfo) => {
    setInfo(r);
    // A schedule that was never saved takes this browser's time zone.
    setF({ ...r.schedule, timezone: r.schedule.enabled || r.schedule.timezone !== "UTC" ? r.schedule.timezone : browserZone() });
  };
  const load = () =>
    api
      .get<BackupScheduleInfo>("/backup/schedule")
      .then(apply)
      .catch((e) => setError(errMsg(e)));
  usePoll(load, 0);

  if (!info || !f)
    return <div className="glass panel">{error ? <ErrorState inline error={error} onRetry={load} /> : <Skeleton lines={5} />}</div>;
  const set = <K extends keyof BackupSchedule>(k: K, v: BackupSchedule[K]) => setF({ ...f, [k]: v });

  const save = async () => {
    setError(null);
    setMsg(null);
    setBusy(true);
    try {
      apply(await api.put<BackupScheduleInfo>("/backup/schedule", f));
      setMsg("Saved");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const runNow = async () => {
    setError(null);
    setMsg(null);
    setBusy(true);
    try {
      await api.post("/backup/run");
      setMsg("Backup written.");
      await load();
    } catch (e) {
      setError(errMsg(e));
      await load();
    } finally {
      setBusy(false);
    }
  };
  const st = info.state;
  const dirty = JSON.stringify(f) !== JSON.stringify(info.schedule);

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Scheduled backups</h3>
        {info.schedule.enabled ? (
          <span className="pill">
            On · next {info.next_run ? new Date(info.next_run).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—"}
          </span>
        ) : (
          <span className="pill">Off</span>
        )}
      </div>
      <div className="subtle fs-ui mb-12">
        Writes a backup to a folder you mount into the hub, such as a NAS share, and keeps the newest few. A failed backup sends a security
        notification.
      </div>
      {info.folder_error && (
        <div className="stack mb-12">
          <div className="error-text">{info.folder_error}</div>
          <div className="faint fs-md">
            Add a mount for the api service in docker-compose.yml, make the host folder writable by user id 10001 (
            <code>sudo chown 10001 /mnt/nas/hub-backups</code>), then run <code>docker compose up -d</code>:
          </div>
          <pre className="task-log max-h-120">{MOUNT_EXAMPLE}</pre>
        </div>
      )}
      <div className="form-grid">
        <label className="field">
          Folder in the container
          <input value={f.directory} onChange={(e) => set("directory", e.target.value)} placeholder="/backups" />
        </label>
        <label className="field">
          How often
          <div className="segmented">
            {(["daily", "weekly"] as const).map((v) => (
              <button type="button" key={v} className={f.frequency === v ? "on" : ""} onClick={() => set("frequency", v)}>
                {v === "daily" ? "Daily" : "Weekly"}
              </button>
            ))}
          </div>
        </label>
        {f.frequency === "weekly" && (
          <label className="field">
            Day
            <select value={f.weekday} onChange={(e) => set("weekday", Number(e.target.value))}>
              {DAYS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          At
          <select value={f.hour} onChange={(e) => set("hour", Number(e.target.value))}>
            {Array.from({ length: 24 }, (_, h) => (
              <option key={h} value={h}>
                {new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              </option>
            ))}
          </select>
          <span className="field-help">
            {f.timezone}
            {f.timezone !== browserZone() && (
              <>
                {" "}
                ·{" "}
                <a
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    set("timezone", browserZone());
                  }}
                >
                  use {browserZone()}
                </a>
              </>
            )}
          </span>
        </label>
        <label className="field">
          Keep the newest
          <input type="number" min={1} max={365} value={f.keep} onChange={(e) => set("keep", Math.max(1, Number(e.target.value) || 1))} />
        </label>
        <label className="check full">
          <input type="checkbox" checked={f.include_history} onChange={(e) => set("include_history", e.target.checked)} /> Include monitor
          history
        </label>
        <label className="check full">
          <input type="checkbox" checked={f.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Back up on this schedule
        </label>
      </div>
      <div className="row mt-12">
        <span className="subtle fs-ui">
          {st.last_attempt_at ? (
            st.last_ok ? (
              `Last backup ${timeAgo(st.last_success_at ?? st.last_attempt_at)} (${formatBytes(st.last_size ?? 0)})`
            ) : (
              <span className="error-text">
                Last attempt {timeAgo(st.last_attempt_at)} failed: {st.last_error}
              </span>
            )
          ) : (
            "No backup written yet."
          )}
        </span>
        <div className="grow" />
        {msg && <span className="subtle">{msg}</span>}
        <button disabled={busy || !!info.folder_error} onClick={runNow}>
          <Play /> Back up now
        </button>
        <button className="primary" disabled={busy || !dirty} onClick={save}>
          <CalendarClock /> Save schedule
        </button>
      </div>
      {error && <div className="error-text mt-8">{error}</div>}
      {info.files.length > 0 && (
        <table className="list mt-14">
          <thead>
            <tr>
              <th>Backup in {info.schedule.directory}</th>
              <th>Made</th>
              <th>Size</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {info.files.map((x) => (
              <tr key={x.name}>
                <td>
                  <code className="fs-md">{x.name}</code>
                </td>
                <td className="subtle">
                  <TimeAgo iso={x.created_at} />
                </td>
                <td className="num">{formatBytes(x.size)}</td>
                <td className="text-right nowrap">
                  <button className="ghost icon" title="Download" aria-label={`Download ${x.name}`} onClick={() => setDownload(x.name)}>
                    <Download />
                  </button>
                  <button className="ghost icon" title="Delete" aria-label={`Delete ${x.name}`} onClick={() => setRemove(x.name)}>
                    <Trash2 />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {download && <DownloadStored name={download} onClose={() => setDownload(null)} />}
      {remove && (
        <ConfirmDialog
          title="Delete backup"
          onClose={() => setRemove(null)}
          onConfirm={async () => {
            await api.del(`/backup/files/${encodeURIComponent(remove)}`);
            setRemove(null);
            await load();
          }}
        >
          Delete <code>{remove}</code> from the backup folder? This can't be undone.
        </ConfirmDialog>
      )}
    </div>
  );
}

/** Downloading a stored backup needs the same password + 2FA step as a fresh one. */
function DownloadStored({ name, onClose }: { name: string; onClose: () => void }) {
  const [r, setR] = useState({ password: "", code: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.download(`/backup/files/${encodeURIComponent(name)}`, r);
      onClose();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Download backup" onClose={onClose}>
      <div className="stack">
        <div className="subtle fs-ui">
          <code>{name}</code>
        </div>
        <div className="form-grid">
          <Reauth value={r} onChange={setR} />
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !ready(r)} onClick={go}>
            <Download /> Download
          </button>
        </div>
      </div>
    </Dialog>
  );
}
