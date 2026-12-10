import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, Check, LayoutGrid, Pencil, Plus, Trash2 } from "lucide-react";
import { api, canEdit, type Dashboard as DashboardData, type Group, type Service, type WidgetT } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import ServiceCard from "../components/ServiceCard";
import ServiceEditor from "../components/ServiceEditor";
import WidgetEditor from "../components/WidgetEditor";
import { HeaderWidget } from "../components/WidgetView";
import { Empty, usePoll } from "../components/common";

const UNGROUPED = "ungrouped";
const key = (g: Group) => `g${g.id}`;
type Containers = Record<string, number[]>;

function SortableCard({ service, onEdit }: { service: Service; onEdit: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: service.id });
  return (
    <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={isDragging ? "card dragging" : undefined}>
      <ServiceCard service={service} editing onEdit={onEdit} dragHandle={{ ...attributes, ...listeners }} />
    </div>
  );
}

function DropZone({ id, cols, children, editing }: { id: string; cols: number; children: ReactNode; editing: boolean }) {
  const { setNodeRef } = useDroppable({ id });
  return (
    <div ref={setNodeRef} className={`cards ${editing ? "editing" : ""}`} style={{ "--cols": cols } as CSSProperties}>
      {children}
    </div>
  );
}

export default function Dashboard() {
  const { user } = useAuth();
  const { appearance } = useTheme();
  const editor = canEdit(user);
  const [data, setData] = useState<DashboardData | null>(null);
  const [editing, setEditing] = useState(false);
  const [containers, setContainers] = useState<Containers>({});
  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const [serviceModal, setServiceModal] = useState<{ service?: Service; groupId?: number | null } | null>(null);
  const [widgetModal, setWidgetModal] = useState<{ widget?: WidgetT } | null>(null);

  const load = useCallback(async () => {
    const d = await api.get<DashboardData>("/dashboard");
    setData(d);
  }, []);

  // Light refresh so monitor dots stay current; paused while rearranging.
  usePoll(() => { if (!editing) load().catch(() => {}); }, 30000, [editing]);

  useEffect(() => {
    if (!data) return;
    const c: Containers = { [UNGROUPED]: [] };
    for (const g of data.groups) c[key(g)] = [];
    for (const s of data.services) {
      const k = s.group_id && c[`g${s.group_id}`] ? `g${s.group_id}` : UNGROUPED;
      c[k].push(s.id);
    }
    setContainers(c);
  }, [data]);

  const byId = useMemo(() => new Map((data?.services ?? []).map((s) => [s.id, s])), [data]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const findContainer = (id: UniqueIdentifier) =>
    typeof id === "string" && id in containers ? id : Object.keys(containers).find((k) => containers[k].includes(id as number));

  const onDragStart = (e: DragStartEvent) => setActiveId(e.active.id);

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over) return;
    const from = findContainer(active.id);
    const to = findContainer(over.id);
    if (!from || !to || from === to) return;
    setContainers((c) => {
      const toItems = c[to];
      const overIndex = toItems.indexOf(over.id as number);
      const index = overIndex >= 0 ? overIndex : toItems.length;
      return {
        ...c,
        [from]: c[from].filter((i) => i !== active.id),
        [to]: [...toItems.slice(0, index), active.id as number, ...toItems.slice(index)],
      };
    });
  };

  const persist = async (c: Containers, groups: Group[]) => {
    await api.put("/layout", {
      groups: groups.map((g) => ({ id: g.id, service_ids: c[key(g)] ?? [] })),
      ungrouped: c[UNGROUPED] ?? [],
    });
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setActiveId(null);
    if (!over || !data) return;
    const from = findContainer(active.id);
    const to = findContainer(over.id);
    if (!from || !to) return;
    let next = containers;
    if (from === to) {
      const oldIndex = containers[from].indexOf(active.id as number);
      const newIndex = containers[to].indexOf(over.id as number);
      if (newIndex >= 0 && oldIndex !== newIndex) next = { ...containers, [to]: arrayMove(containers[to], oldIndex, newIndex) };
    }
    setContainers(next);
    persist(next, data.groups).catch((e) => alert(e.message));
  };

  const moveGroup = async (g: Group, dir: -1 | 1) => {
    if (!data) return;
    const groups = [...data.groups];
    const i = groups.findIndex((x) => x.id === g.id);
    const j = i + dir;
    if (j < 0 || j >= groups.length) return;
    [groups[i], groups[j]] = [groups[j], groups[i]];
    setData({ ...data, groups });
    await persist(containers, groups);
  };

  const addGroup = async () => {
    const name = prompt("Group name");
    if (!name) return;
    await api.post("/groups", { name });
    load();
  };

  const editGroup = async (g: Group) => {
    const name = prompt("Rename group", g.name);
    if (!name) return;
    await api.patch(`/groups/${g.id}`, { ...g, name });
    load();
  };

  const setGroupCols = async (g: Group, columns: number) => {
    await api.patch(`/groups/${g.id}`, { ...g, columns });
    load();
  };

  const deleteGroup = async (g: Group) => {
    if (!confirm(`Delete group "${g.name}"? Its services move to Ungrouped.`)) return;
    await api.del(`/groups/${g.id}`);
    load();
  };

  if (!data) return <div className="subtle">Loading…</div>;

  const visible = (ids: number[]) =>
    ids.map((id) => byId.get(id)).filter((s): s is Service => !!s && (editing || s.show_on_dashboard));

  const sections: { id: string; group?: Group; title: string; cols: number }[] = [
    ...data.groups.map((g) => ({ id: key(g), group: g, title: g.name, cols: g.columns })),
    { id: UNGROUPED, title: "Ungrouped", cols: 4 },
  ];

  const renderSection = (sec: (typeof sections)[number], index: number) => {
    const items = visible(containers[sec.id] ?? []);
    if (!editing && items.length === 0) return null;
    if (sec.id === UNGROUPED && !editing && items.length === 0) return null;
    return (
      <section className="group" key={sec.id}>
        <div className="group-head">
          <h2>{sec.title}</h2>
          <span className="count">{items.length}</span>
          <div className="grow" />
          {editing && sec.group && (
            <>
              <select value={sec.group.columns} onChange={(e) => setGroupCols(sec.group!, Number(e.target.value))} style={{ width: "auto" }} title="Columns">
                {[2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n} cols</option>)}
              </select>
              <button className="ghost icon" title="Move up" disabled={index === 0} onClick={() => moveGroup(sec.group!, -1)}><ArrowUp /></button>
              <button className="ghost icon" title="Move down" disabled={index === data.groups.length - 1} onClick={() => moveGroup(sec.group!, 1)}><ArrowDown /></button>
              <button className="ghost icon" title="Rename" onClick={() => editGroup(sec.group!)}><Pencil /></button>
              <button className="ghost icon danger" title="Delete group" onClick={() => deleteGroup(sec.group!)}><Trash2 /></button>
            </>
          )}
          {editing && (
            <button className="ghost icon" title="Add service here" onClick={() => setServiceModal({ groupId: sec.group?.id ?? null })}><Plus /></button>
          )}
        </div>
        {editing ? (
          <SortableContext items={items.map((s) => s.id)} strategy={rectSortingStrategy}>
            <DropZone id={sec.id} cols={sec.cols} editing>
              {items.map((s) => <SortableCard key={s.id} service={s} onEdit={() => setServiceModal({ service: s })} />)}
            </DropZone>
          </SortableContext>
        ) : (
          <div className="cards" style={{ "--cols": sec.cols } as CSSProperties}>
            {items.map((s) => <ServiceCard key={s.id} service={s} />)}
          </div>
        )}
      </section>
    );
  };

  const activeService = activeId != null ? byId.get(activeId as number) : undefined;

  return (
    <div className={appearance.card_style === "compact" ? "compact" : ""}>
      <div className="page-head">
        <div className="grow" />
        {editor && editing && (
          <>
            <button onClick={() => setWidgetModal({})}><Plus /> Widget</button>
            <button onClick={addGroup}><Plus /> Group</button>
            <button onClick={() => setServiceModal({})}><Plus /> Service</button>
          </>
        )}
        {editor && (
          <button className={editing ? "primary" : ""} onClick={() => { setEditing(!editing); if (editing) load(); }}>
            {editing ? <><Check /> Done</> : <><Pencil /> Edit</>}
          </button>
        )}
      </div>

      {data.header_widgets.length > 0 && (
        <div className="header-widgets">
          {data.header_widgets.map((w) => (
            <div key={w.id} style={{ position: "relative" }}>
              <HeaderWidget widget={w} />
              {editing && (
                <button className="ghost icon" style={{ position: "absolute", top: 6, right: 6 }} onClick={() => setWidgetModal({ widget: w })}><Pencil /></button>
              )}
            </div>
          ))}
        </div>
      )}

      {data.services.length === 0 && !editing && (
        <div className="glass panel">
          <Empty icon={<LayoutGrid />}>
            No services yet.{" "}
            {editor ? <a href="#" onClick={(e) => { e.preventDefault(); setEditing(true); setServiceModal({}); }}>Add your first one</a> : "Ask an editor to add some."}
          </Empty>
        </div>
      )}

      {editing ? (
        <DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd} onDragCancel={() => setActiveId(null)}>
          {sections.map(renderSection)}
          <DragOverlay>{activeService ? <ServiceCard service={activeService} editing /> : null}</DragOverlay>
        </DndContext>
      ) : (
        sections.map(renderSection)
      )}

      {serviceModal && (
        <ServiceEditor
          service={serviceModal.service}
          groups={data.groups}
          defaultGroupId={serviceModal.groupId}
          onClose={() => setServiceModal(null)}
          onSaved={() => { setServiceModal(null); load(); }}
          onDeleted={() => { setServiceModal(null); load(); }}
        />
      )}
      {widgetModal && (
        <WidgetEditor serviceId={null} widget={widgetModal.widget} onClose={() => setWidgetModal(null)} onSaved={() => { setWidgetModal(null); load(); }} />
      )}
    </div>
  );
}
