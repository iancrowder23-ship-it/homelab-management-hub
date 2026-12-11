import { useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { Dashboard, Group } from "../lib/api";
import { useAuth } from "../auth";
import { ServiceIcon, errMsg } from "./common";
import { Dialog } from "../ui";

/** A group order for this user: their saved order first, then any groups they haven't seen yet. */
export function personalGroupOrder(groups: Group[], saved: number[] | null | undefined): number[] {
  const ids = groups.map((g) => g.id);
  const mine = (saved ?? []).filter((id) => ids.includes(id));
  return [...mine, ...ids.filter((id) => !mine.includes(id))];
}

/**
 * "Customize my view": hide services and reorder groups for yourself only, on top of the shared
 * layout that editors arrange. Stored in your preferences; the shared layout doesn't change.
 */
export default function LayoutCustomizer({ data, onClose }: { data: Dashboard; onClose: () => void }) {
  const { prefs, savePrefs } = useAuth();
  const [order, setOrder] = useState(() => personalGroupOrder(data.groups, prefs.group_order));
  const [hidden, setHidden] = useState(() => new Set(prefs.hidden_services ?? []));
  const [error, setError] = useState<string | null>(null);
  const groups = new Map(data.groups.map((g) => [g.id, g]));
  const listed = data.services.filter((s) => s.show_on_dashboard);
  const ungrouped = listed.filter((s) => !s.group_id || !groups.has(s.group_id));

  const move = (i: number, dir: -1 | 1) => {
    const next = [...order];
    [next[i], next[i + dir]] = [next[i + dir], next[i]];
    setOrder(next);
  };
  const toggle = (id: number) =>
    setHidden((h) => {
      const n = new Set(h);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const save = async (body: { hidden_services: number[]; group_order: number[] }) => {
    try {
      await savePrefs(body);
      onClose();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const row = (s: (typeof listed)[number]) => (
    <label key={s.id} className="check customize-svc">
      <input type="checkbox" checked={!hidden.has(s.id)} onChange={() => toggle(s.id)} />
      <ServiceIcon icon={s.icon} name={s.name} />
      {s.name}
    </label>
  );

  return (
    <Dialog title="Customize my view" onClose={onClose}>
      <div className="stack">
        <p className="subtle m-0">
          Only you see these changes. Untick services you don't need and move groups up or down; editors still arrange the shared layout
          everyone else sees.
        </p>
        <div className="customize-list">
          {order.map((id, i) => {
            const g = groups.get(id)!;
            const items = listed.filter((s) => s.group_id === id);
            return (
              <div key={id} className="customize-group">
                <div className="row">
                  <strong className="grow">{g.name}</strong>
                  <button className="ghost icon" aria-label="Move up" data-tip="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                    <ArrowUp />
                  </button>
                  <button
                    className="ghost icon"
                    aria-label="Move down"
                    data-tip="Move down"
                    disabled={i === order.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown />
                  </button>
                </div>
                {items.length ? items.map(row) : <div className="faint fs-md">No services</div>}
              </div>
            );
          })}
          {ungrouped.length > 0 && (
            <div className="customize-group">
              <strong>Ungrouped</strong>
              {ungrouped.map(row)}
            </div>
          )}
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={() => save({ hidden_services: [], group_order: [] })}>Reset to the shared layout</button>
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={() => save({ hidden_services: [...hidden], group_order: order })}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}
