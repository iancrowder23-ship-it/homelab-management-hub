import { useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { api, type Role, type User } from "../../lib/api";
import { errMsg } from "../../components/common";
import { Dialog, useConfirm, TimeAgo, ErrorState, Skeleton } from "../../ui";
import { useApi } from "../../lib/hooks";

function UserEditor({ user, onClose, onSaved }: { user?: User; onClose: () => void; onSaved: () => void }) {
  const confirm = useConfirm();
  const [f, setF] = useState({
    username: user?.username ?? "",
    display_name: user?.display_name ?? "",
    role: (user?.role ?? "viewer") as Role,
    password: "",
    is_active: user?.is_active ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  const save = async () => {
    try {
      if (user)
        await api.patch(`/users/${user.id}`, {
          display_name: f.display_name || null,
          role: f.role,
          is_active: f.is_active,
          password: f.password || null,
        });
      else await api.post("/users", { username: f.username, display_name: f.display_name || null, role: f.role, password: f.password });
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
        message: "They set it up again at their next sign-in.",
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
            <select value={f.role} onChange={(e) => set("role", e.target.value)}>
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
        </div>
        <div className="faint fs-sm">New users set up their authenticator app at first sign-in.</div>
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
                <td>{u.totp_enabled ? "On" : <span className="faint">Pending</span>}</td>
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
  );
}
