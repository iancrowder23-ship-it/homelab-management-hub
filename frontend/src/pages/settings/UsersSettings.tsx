import { useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { api, type Role, type User } from "../../lib/api";
import { errMsg } from "../../components/common";
import { Dialog, useConfirm, TimeAgo, DateTime, ErrorState, Skeleton, useToast } from "../../ui";
import { useApi } from "../../lib/hooks";

function UserEditor({ user, onClose, onSaved }: { user?: User; onClose: () => void; onSaved: () => void }) {
  const confirm = useConfirm();
  const [f, setF] = useState({
    username: user?.username ?? "",
    display_name: user?.display_name ?? "",
    role: (user?.role ?? "viewer") as Role,
    password: "",
    is_active: user?.is_active ?? true,
    totp_required: user?.totp_required ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  // Admins always need 2FA; making someone an admin turns the requirement back on.
  const setRole = (role: Role) => setF((x) => ({ ...x, role, totp_required: role === "admin" ? true : x.totp_required }));

  const save = async () => {
    try {
      if (user)
        await api.patch(`/users/${user.id}`, {
          display_name: f.display_name || null,
          role: f.role,
          is_active: f.is_active,
          password: f.password || null,
          totp_required: f.totp_required,
        });
      else
        await api.post("/users", {
          username: f.username,
          display_name: f.display_name || null,
          role: f.role,
          password: f.password,
          totp_required: f.totp_required,
        });
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const resetTotp = async () => {
    if (
      !user ||
      !(await confirm({
        title: `Reset 2FA for ${user.username}?`,
        message: user.totp_required
          ? "They set it up again at their next sign-in."
          : "Their authenticator is removed. 2FA isn't required for them, so they won't be asked to set it up again.",
        confirmLabel: "Reset 2FA",
      }))
    )
      return;
    try {
      await api.patch(`/users/${user.id}`, { reset_totp: true });
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const remove = async () => {
    if (!user || !(await confirm({ title: `Delete ${user.username}?`, message: "Their account and sessions are removed." }))) return;
    try {
      await api.del(`/users/${user.id}`);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title={user ? `Edit ${user.username}` : "Add user"} onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Username
            <input value={f.username} disabled={!!user} onChange={(e) => set("username", e.target.value)} />
          </label>
          <label className="field">
            Display name
            <input value={f.display_name} onChange={(e) => set("display_name", e.target.value)} />
          </label>
          <label className="field">
            Role
            <select value={f.role} onChange={(e) => setRole(e.target.value as Role)}>
              <option value="viewer">Viewer — dashboard, docs, status</option>
              <option value="editor">Editor — + edit services, vault, power actions</option>
              <option value="admin">Admin — + users, Proxmox, consoles, settings</option>
            </select>
          </label>
          <label className="field">
            {user ? "New password (optional)" : "Initial password"}
            <input type="password" autoComplete="new-password" value={f.password} onChange={(e) => set("password", e.target.value)} />
          </label>
          {user && (
            <label className="check full">
              <input type="checkbox" checked={f.is_active} onChange={(e) => set("is_active", e.target.checked)} /> Active
            </label>
          )}
          <label className="check full">
            <input
              type="checkbox"
              checked={f.totp_required}
              disabled={f.role === "admin"}
              onChange={(e) => set("totp_required", e.target.checked)}
            />{" "}
            Require 2FA
          </label>
        </div>
        <div className="faint fs-sm">
          {f.role === "admin"
            ? "Admins always need 2FA."
            : f.totp_required
              ? user
                ? "They sign in with their password and a code from their authenticator app."
                : "New users set up their authenticator app at first sign-in."
              : "They sign in with just their password: no code and no authenticator setup. Anyone who learns the password gets in, so keep this for low-risk accounts."}
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {user && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          {user?.totp_enabled && <button onClick={resetTotp}>Reset 2FA</button>}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export default function UsersSettings() {
  const { data: users, error, reload: load } = useApi<User[]>("/users");
  const [modal, setModal] = useState<{ user?: User } | null>(null);
  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head">
          <h3>Users</h3>
          <div className="grow" />
          <button onClick={() => setModal({})}>
            <Plus /> Add user
          </button>
        </div>
        {error && <ErrorState inline error={error} onRetry={load} />}
        {!users && !error && <Skeleton lines={4} />}
        {users && (
          <table className="list">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>2FA</th>
                <th>Last sign-in</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.is_active ? undefined : "dimmed"}>
                  <td>
                    <div className="strong">{u.display_name || u.username}</div>
                    <div className="faint fs-sm">{u.username}</div>
                  </td>
                  <td>
                    <span className="pill">{u.role}</span>
                  </td>
                  <td>
                    {!u.totp_required ? (
                      <span className="faint">Not required</span>
                    ) : u.totp_enabled ? (
                      "On"
                    ) : (
                      <span className="faint">Pending</span>
                    )}
                  </td>
                  <td className="subtle">
                    <TimeAgo iso={u.last_login_at} />
                  </td>
                  <td className="text-right">
                    <button className="ghost icon" aria-label={`Edit ${u.username}`} data-tip="Edit" onClick={() => setModal({ user: u })}>
                      <Pencil />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {modal && (
          <UserEditor
            user={modal.user}
            onClose={() => setModal(null)}
            onSaved={() => {
              setModal(null);
              load();
            }}
          />
        )}
      </div>
      <WallDisplays />
    </div>
  );
}

interface DisplayDevice {
  id: number;
  name: string;
  created_at: string;
  created_by: string | null;
  last_seen_at: string | null;
  last_ip: string | null;
}

/** Pair a wall tablet (it shows a code at /display) and remove paired ones. */
function WallDisplays() {
  const confirm = useConfirm();
  const toast = useToast();
  const { data, reload } = useApi<DisplayDevice[]>("/display/devices");
  const [f, setF] = useState({ pair_code: "", name: "", password: "", code: "" });
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const pair = async () => {
    setError(null);
    try {
      await api.post("/display/pair/approve", f);
      setF({ pair_code: "", name: "", password: "", code: "" });
      setAdding(false);
      toast.success("Paired. The display shows the board within a few seconds.");
      reload();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const remove = async (d: DisplayDevice) => {
    if (
      !(await confirm({
        title: `Remove ${d.name}?`,
        message: "It stops showing the board right away and has to be paired again.",
        confirmLabel: "Remove",
      }))
    )
      return;
    await api.del(`/display/devices/${d.id}`);
    reload();
  };
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Wall displays</h3>
        <div className="grow" />
        {!adding && (
          <button onClick={() => setAdding(true)}>
            <Plus /> Pair a display
          </button>
        )}
      </div>
      <div className="subtle fs-ui mb-10">
        A tablet on the wall can show the status board without anyone&rsquo;s account: open <code>{window.location.origin}/display</code> on
        it, then enter the code it shows here. It only sees service names, logos and states.
      </div>
      {adding && (
        <div className="stack mb-12">
          <div className="form-grid">
            <label className="field">
              Code on the display
              <input
                value={f.pair_code}
                placeholder="ABCD-EFGH"
                autoComplete="off"
                onChange={(e) => setF({ ...f, pair_code: e.target.value.toUpperCase() })}
              />
            </label>
            <label className="field">
              Name
              <input value={f.name} placeholder="Kitchen tablet" onChange={(e) => setF({ ...f, name: e.target.value })} />
            </label>
            <label className="field">
              Your password
              <input
                type="password"
                autoComplete="current-password"
                value={f.password}
                onChange={(e) => setF({ ...f, password: e.target.value })}
              />
            </label>
            <label className="field">
              Your 2FA code
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                value={f.code}
                onChange={(e) => setF({ ...f, code: e.target.value })}
              />
            </label>
          </div>
          {error && <div className="error-text">{error}</div>}
          <div className="row end">
            <button onClick={() => setAdding(false)}>Cancel</button>
            <button className="primary" disabled={!f.pair_code || !f.name || !f.password || !f.code} onClick={pair}>
              Pair
            </button>
          </div>
        </div>
      )}
      {data && data.length > 0 && (
        <table className="list">
          <tbody>
            {data.map((d) => (
              <tr key={d.id}>
                <td>
                  <div className="strong">{d.name}</div>
                  <div className="faint fs-sm">
                    paired <DateTime iso={d.created_at} />
                    {d.created_by ? ` by ${d.created_by}` : ""}
                  </div>
                </td>
                <td className="subtle fs-md">
                  {d.last_seen_at ? (
                    <>
                      last seen <TimeAgo iso={d.last_seen_at} />
                      {d.last_ip ? ` from ${d.last_ip}` : ""}
                    </>
                  ) : (
                    "not seen yet"
                  )}
                </td>
                <td className="text-right">
                  <button className="ghost" onClick={() => remove(d)}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
