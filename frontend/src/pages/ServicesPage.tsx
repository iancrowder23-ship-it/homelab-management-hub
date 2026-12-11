import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  GripVertical,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
  WandSparkles,
} from "lucide-react";
import { api, canEdit, servicePath, type Group, type LogoFillResult, type Service, type WidgetT } from "../lib/api";
import { isDegraded, statusRank, useServices, worstStatus } from "../lib/services";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import ServiceCard, { ServiceRow } from "../components/ServiceCard";
import ServiceEditor from "../components/ServiceEditor";
import GroupEditor from "../components/GroupEditor";
import WidgetEditor from "../components/WidgetEditor";
import { HeaderWidget } from "../components/WidgetView";
import { BookmarkSection } from "../components/Bookmarks";
import LayoutCustomizer, { personalGroupOrder } from "../components/LayoutCustomizer";
import { Dot, ServiceIcon, errMsg } from "../components/common";
import { ConfirmDialog, EmptyState, ErrorState, PageSkeleton, Kbd, useToast, usePageMenu } from "../ui";
import { usePageTitle } from "../lib/title";
import { useShortcut } from "../lib/shortcuts";

const UNGROUPED = "ungrouped";
const zoneId = (g: Group) => `g${g.id}`; // card drop zone for a group
const sortId = (id: number) => `group-${id}`; // the group itself, when reordering groups
const isGroupDrag = (id: UniqueIdentifier) => typeof id === "string" && id.startsWith("group-");
type Containers = Record<string, number[]>;
type StatusFilter = "up" | "warn" | "down" | "attention" | null;

function SortableCard({ service, onEdit }: { service: Service; onEdit: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: service.id });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={isDragging ? "card dragging" : undefined}
    >
      <ServiceCard service={service} editing onEdit={onEdit} dragHandle={{ ...attributes, ...listeners }} />
    </div>
  );
}

function DropZone({ id, cols, children }: { id: string; cols: number; children: ReactNode }) {
  const { setNodeRef } = useDroppable({ id });
  return (
    <div ref={setNodeRef} className="cards editing" style={{ "--cols": cols } as CSSProperties}>
      {children}
    </div>
  );
}

/** A group section that can be dragged by its handle to reorder groups (edit mode only). */
function SortableGroup({ id, children }: { id: number; children: (handle: ReactNode) => ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: sortId(id) });
  const handle = (
    <button
      className="ghost icon drag-handle"
      aria-label="Drag to reorder groups"
      data-tip="Drag to reorder groups"
      {...attributes}
      {...listeners}
    >
      <GripVertical />
    </button>
  );
  return (
    <section
      ref={setNodeRef}
      className={`group ${isDragging ? "dragging" : ""}`}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      {children(handle)}
    </section>
  );
}

export default function ServicesPage() {
  const nav = useNavigate();
  const { user, prefs, savePrefs } = useAuth();
  const { appearance } = useTheme();
  const { data, reload, error: loadError } = useServices();
  const toast = useToast();
  const [findingLogos, setFindingLogos] = useState(false);
  const findLogos = async () => {
    setFindingLogos(true);
    try {
      const r = await api.post<LogoFillResult>("/icons/detect-all", { probe: true });
      await reload();
      const n = r.updated.length;
      const left = r.unknown.length;
      toast.success(
        (n ? `Found ${n} logo${n === 1 ? "" : "s"}.` : "No new logos found.") +
          (left ? ` ${left} service${left === 1 ? " has" : "s have"} no known logo; pick one in the service's settings.` : ""),
      );
    } catch (e) {
      toast.error(e);
    } finally {
      setFindingLogos(false);
    }
  };
  const editor = canEdit(user);
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState(false);
  const [containers, setContainers] = useState<Containers>({});
  const [groupOrder, setGroupOrder] = useState<number[]>([]);
  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [serviceModal, setServiceModal] = useState<{ service?: Service; groupId?: number | null } | null>(null);
  const [widgetModal, setWidgetModal] = useState<{ widget?: WidgetT } | null>(null);
  const [groupModal, setGroupModal] = useState<{ group?: Group } | null>(null);
  const [deleting, setDeleting] = useState<Group | null>(null);
  const [customizing, setCustomizing] = useState(false);

  // Filters live in the URL so they survive reloads and can be linked to.
  const q = params.get("q") ?? "";
  const tag = params.get("tag") ?? "";
  const groupFilter = params.get("group") ?? "";
  const statusFilter = (params.get("status") as StatusFilter) || null;
  const setParam = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const view = prefs.services_view ?? "grid";
  const sort = prefs.services_sort ?? "manual";
  const filtering = !editing && !!(q || tag || groupFilter || statusFilter);

  // Rebuild the drag-and-drop containers whenever fresh data arrives (but not mid-drag).
  useEffect(() => {
    if (!data || activeId != null) return;
    const c: Containers = { [UNGROUPED]: [] };
    for (const g of data.groups) c[zoneId(g)] = [];
    for (const s of data.services) {
      const k = s.group_id && c[`g${s.group_id}`] ? `g${s.group_id}` : UNGROUPED;
      c[k].push(s.id);
    }
    setContainers(c);
    setGroupOrder(data.groups.map((g) => g.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const byId = useMemo(() => new Map((data?.services ?? []).map((s) => [s.id, s])), [data]);
  const groupsById = useMemo(() => new Map((data?.groups ?? []).map((g) => [g.id, g])), [data]);
  const allTags = useMemo(() => [...new Set((data?.services ?? []).flatMap((s) => s.tags))].sort(), [data]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Groups only collide with groups; cards only with cards and drop zones.
  const collision: CollisionDetection = (args) => {
    const groupDrag = isGroupDrag(args.active.id);
    const droppableContainers = args.droppableContainers.filter((c) => isGroupDrag(c.id) === groupDrag);
    return groupDrag ? closestCenter({ ...args, droppableContainers }) : closestCorners({ ...args, droppableContainers });
  };

  const findContainer = (id: UniqueIdentifier) =>
    typeof id === "string" && id in containers ? id : Object.keys(containers).find((k) => containers[k].includes(id as number));

  const persist = async (c: Containers, order: number[]) => {
    try {
      await api.put("/layout", {
        groups: order.map((id) => ({ id, service_ids: c[`g${id}`] ?? [] })),
        ungrouped: c[UNGROUPED] ?? [],
      });
      setError(null);
    } catch (e) {
      setError(`Couldn't save the new order: ${errMsg(e)}`);
    }
  };

  const onDragStart = (e: DragStartEvent) => setActiveId(e.active.id);

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over || isGroupDrag(active.id)) return;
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

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setActiveId(null);
    if (!over) return;
    if (isGroupDrag(active.id)) {
      const oldIndex = groupOrder.indexOf(Number(String(active.id).slice(6)));
      const newIndex = groupOrder.indexOf(Number(String(over.id).slice(6)));
      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
      const order = arrayMove(groupOrder, oldIndex, newIndex);
      setGroupOrder(order);
      persist(containers, order);
      return;
    }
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
    persist(next, groupOrder);
  };

  usePageTitle("Services");
  usePageMenu([
    {
      title: "Services",
      items: [
        editor && { label: "Add service…", icon: <Plus />, onSelect: () => setServiceModal({}) },
        editor && { label: "Add group…", icon: <Plus />, onSelect: () => setGroupModal({}) },
        editor && {
          label: editing ? "Done editing" : "Edit layout",
          icon: editing ? <Check /> : <Pencil />,
          hint: <Kbd combo="e" />,
          onSelect: () => {
            setEditing(!editing);
            if (editing) reload();
          },
        },
        { label: "Customize my view…", icon: <SlidersHorizontal />, onSelect: () => setCustomizing(true) },
        {
          label: "View",
          icon: view === "grid" ? <LayoutGrid /> : <List />,
          submenu: [
            { label: "Grid", checked: view === "grid", onSelect: () => savePrefs({ services_view: "grid" }).catch(toast.error) },
            { label: "List", checked: view === "list", onSelect: () => savePrefs({ services_view: "list" }).catch(toast.error) },
          ],
        },
        {
          label: "Sort",
          icon: <List />,
          submenu: (
            [
              ["manual", "My order"],
              ["name", "Name"],
              ["status", "Status (problems first)"],
            ] as const
          ).map(([id, label]) => ({ label, checked: sort === id, onSelect: () => savePrefs({ services_sort: id }).catch(toast.error) })),
        },
        (data?.header_widgets.length ?? 0) > 0 && {
          label: prefs.hide_header_widgets ? "Show header widgets" : "Hide header widgets",
          icon: prefs.hide_header_widgets ? <Eye /> : <EyeOff />,
          onSelect: () => savePrefs({ hide_header_widgets: !prefs.hide_header_widgets }).catch(toast.error),
        },
        editor && { label: "Find missing logos", icon: <WandSparkles />, disabled: findingLogos, onSelect: findLogos },
      ],
    },
  ]);
  useShortcut(
    "e",
    () => {
      setEditing((v) => !v);
      if (editing) reload();
    },
    { enabled: editor && !!data },
  );

  if (!data && loadError)
    return <ErrorState error={loadError} onRetry={() => reload().catch(toast.error)} title="Couldn't load your services" />;
  if (!data) return <PageSkeleton cards={8} panels={0} />;

  // --- what's shown ---------------------------------------------------------------
  const listed = data.services.filter((s) => s.show_on_dashboard && !(prefs.hidden_services ?? []).includes(s.id));
  const counts = { up: 0, warn: 0, down: 0 };
  for (const s of listed) {
    const st = worstStatus(s);
    if (st === "up" || st === "warn" || st === "down") counts[st] += 1;
  }

  const hidden = new Set(prefs.hidden_services ?? []);
  const matches = (s: Service) => {
    if (!editing && (!s.show_on_dashboard || hidden.has(s.id))) return false;
    if (!filtering) return true;
    const st = worstStatus(s);
    if (statusFilter === "attention" ? st !== "down" && st !== "warn" && !isDegraded(s) : statusFilter && st !== statusFilter) return false;
    if (tag && !s.tags.includes(tag)) return false;
    if (groupFilter && String(s.group_id ?? UNGROUPED) !== groupFilter) return false;
    if (q) {
      const hay = `${s.name} ${s.description ?? ""} ${s.url ?? ""} ${s.ip ?? ""} ${s.tags.join(" ")}`.toLowerCase();
      if (!hay.includes(q.toLowerCase())) return false;
    }
    return true;
  };

  const ordered = (ids: number[]) => {
    const items = ids.map((id) => byId.get(id)).filter((s): s is Service => !!s && matches(s));
    if (editing || sort === "manual") return items;
    return [...items].sort((a, b) =>
      sort === "name" ? a.name.localeCompare(b.name) : statusRank(a) - statusRank(b) || a.name.localeCompare(b.name),
    );
  };

  const isCollapsed = (g: Group) => {
    if (editing || filtering) return false; // never hide matches or drop targets
    return prefs.collapsed_groups?.[String(g.id)] ?? g.collapsed;
  };
  const toggleCollapsed = (g: Group) =>
    savePrefs({ collapsed_groups: { ...(prefs.collapsed_groups ?? {}), [String(g.id)]: !isCollapsed(g) } }).catch(() => {});

  // Editing shows the shared order; otherwise each user's own order (Customize my view) applies.
  const viewOrder = editing
    ? groupOrder
    : personalGroupOrder(
        groupOrder.map((id) => groupsById.get(id)).filter((g): g is Group => !!g),
        prefs.group_order,
      );
  const groups = viewOrder.map((id) => groupsById.get(id)).filter((g): g is Group => !!g);
  const visibleCount = data.services.filter(matches).length;

  const renderItems = (sectionId: string, items: Service[], cols: number) => {
    if (editing) {
      return (
        <SortableContext items={items.map((s) => s.id)} strategy={rectSortingStrategy}>
          <DropZone id={sectionId} cols={cols}>
            {items.map((s) => (
              <SortableCard key={s.id} service={s} onEdit={() => setServiceModal({ service: s })} />
            ))}
          </DropZone>
        </SortableContext>
      );
    }
    if (view === "list")
      return (
        <div className="glass svc-list">
          {items.map((s) => (
            <ServiceRow key={s.id} service={s} />
          ))}
        </div>
      );
    return (
      <div className="cards" style={{ "--cols": cols } as CSSProperties}>
        {items.map((s) => (
          <ServiceCard key={s.id} service={s} />
        ))}
      </div>
    );
  };

  const groupHead = (g: Group | null, count: number, collapsed: boolean, handle?: ReactNode) => (
    <div className="group-head">
      {editing && handle}
      {g && !editing ? (
        <button className={`collapse-btn ${collapsed ? "collapsed" : ""}`} onClick={() => toggleCollapsed(g)} aria-expanded={!collapsed}>
          <ChevronDown className="chev" />
          {g.icon && <ServiceIcon icon={g.icon} name={g.name} />}
          <h2>{g.name}</h2>
        </button>
      ) : (
        <>
          {g?.icon && <ServiceIcon icon={g.icon} name={g.name} />}
          <h2>{g ? g.name : "Ungrouped"}</h2>
        </>
      )}
      <span className="count">{count}</span>
      <div className="grow" />
      {editing && g && (
        <>
          <button className="ghost icon" aria-label="Edit group" data-tip="Edit group" onClick={() => setGroupModal({ group: g })}>
            <Pencil />
          </button>
          <button className="ghost icon danger" aria-label="Delete group" data-tip="Delete group" onClick={() => setDeleting(g)}>
            <Trash2 />
          </button>
        </>
      )}
      {editing && (
        <button
          className="ghost icon"
          aria-label="Add service here"
          data-tip="Add service here"
          onClick={() => setServiceModal({ groupId: g?.id ?? null })}
        >
          <Plus />
        </button>
      )}
    </div>
  );

  const groupBody = (g: Group, handle?: ReactNode) => {
    const items = ordered(containers[zoneId(g)] ?? []);
    const collapsed = isCollapsed(g);
    return (
      <>
        {groupHead(g, items.length, collapsed, handle)}
        {!collapsed && renderItems(zoneId(g), items, g.columns)}
      </>
    );
  };

  // Bookmarks follow the text filter; any other filter is about services, so they're hidden.
  const bookmarks = !filtering
    ? data.bookmarks
    : statusFilter || tag || groupFilter
      ? []
      : data.bookmarks.filter((b) => `${b.name} ${b.category} ${b.description ?? ""} ${b.url}`.toLowerCase().includes(q.toLowerCase()));

  const ungroupedItems = ordered(containers[UNGROUPED] ?? []);
  const ungrouped = (editing || ungroupedItems.length > 0) && (
    <section className="group" key={UNGROUPED}>
      {groupHead(null, ungroupedItems.length, false)}
      {renderItems(UNGROUPED, ungroupedItems, 4)}
    </section>
  );

  const activeService = activeId != null && !isGroupDrag(activeId) ? byId.get(activeId as number) : undefined;
  const activeGroup = activeId != null && isGroupDrag(activeId) ? groupsById.get(Number(String(activeId).slice(6))) : undefined;
  const showHeader = data.header_widgets.length > 0 && (editing || !prefs.hide_header_widgets);
  const summaryBtn = (key: "up" | "warn" | "down", n: number) => (
    <button
      className={statusFilter === key ? "on" : ""}
      aria-pressed={statusFilter === key}
      onClick={() => setParam("status", statusFilter === key ? null : key)}
      title={`Show only ${key} services`}
    >
      <Dot status={key} /> {n} {key}
    </button>
  );

  return (
    <div className={appearance.card_style === "compact" ? "compact" : ""}>
      <div className="page-head">
        <h1>Services</h1>
        {!editing && counts.up + counts.warn + counts.down > 0 && (
          <div className="status-summary">
            {summaryBtn("up", counts.up)}
            {counts.warn > 0 && summaryBtn("warn", counts.warn)}
            {counts.down > 0 && summaryBtn("down", counts.down)}
          </div>
        )}
        <div className="grow" />
        {editor && editing && (
          <>
            <button onClick={() => setWidgetModal({})}>
              <Plus /> Widget
            </button>
            <button onClick={() => setGroupModal({})}>
              <Plus /> Group
            </button>
            <button onClick={() => setServiceModal({})}>
              <Plus /> Service
            </button>
            <button onClick={findLogos} disabled={findingLogos} data-tip="Give every service without a logo its official one">
              <WandSparkles /> {findingLogos ? "Finding logos…" : "Find logos"}
            </button>
          </>
        )}
        {editor && (
          <button
            className={`desktop-only ${editing ? "primary" : ""}`}
            onClick={() => {
              setEditing(!editing);
              if (editing) reload();
            }}
          >
            {editing ? (
              <>
                <Check /> Done
              </>
            ) : (
              <>
                <Pencil /> Edit <Kbd combo="e" />
              </>
            )}
          </button>
        )}
      </div>

      {!editing && data.services.length > 0 && (
        <div className="toolbar">
          <input
            type="search"
            placeholder="Filter services…"
            value={q}
            onChange={(e) => setParam("q", e.target.value)}
            aria-label="Filter services"
          />
          {allTags.length > 0 && (
            <select className="desktop-only" value={tag} onChange={(e) => setParam("tag", e.target.value)} aria-label="Tag">
              <option value="">All tags</option>
              {allTags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          )}
          {data.groups.length > 0 && (
            <select className="desktop-only" value={groupFilter} onChange={(e) => setParam("group", e.target.value)} aria-label="Group">
              <option value="">All groups</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
              <option value={UNGROUPED}>Ungrouped</option>
            </select>
          )}
          <button
            className={`toggle-btn ${statusFilter === "attention" ? "on" : ""}`}
            aria-pressed={statusFilter === "attention"}
            onClick={() => setParam("status", statusFilter === "attention" ? null : "attention")}
          >
            <AlertTriangle /> Needs attention
          </button>
          {filtering && (
            <button className="ghost" onClick={() => setParams({}, { replace: true })}>
              Clear
            </button>
          )}
          <div className="grow" />
          <select
            className="desktop-only"
            value={sort}
            onChange={(e) => savePrefs({ services_sort: e.target.value as typeof sort }).catch(toast.error)}
            aria-label="Sort"
          >
            <option value="manual">Manual order</option>
            <option value="name">Name</option>
            <option value="status">Status</option>
          </select>
          <div className="segmented desktop-only" role="group" aria-label="View">
            <button
              className={view === "grid" ? "on" : ""}
              aria-label="Grid"
              data-tip="Grid"
              aria-pressed={view === "grid"}
              onClick={() => savePrefs({ services_view: "grid" }).catch(toast.error)}
            >
              <LayoutGrid size={15} />
            </button>
            <button
              className={view === "list" ? "on" : ""}
              aria-label="List"
              data-tip="List"
              aria-pressed={view === "list"}
              onClick={() => savePrefs({ services_view: "list" }).catch(toast.error)}
            >
              <List size={15} />
            </button>
          </div>
          <button
            className={`ghost icon ${prefs.hidden_services?.length || prefs.group_order?.length ? "on" : ""}`}
            aria-label="Customize my view (only you see it)"
            data-tip="Customize my view (only you see it)"
            onClick={() => setCustomizing(true)}
          >
            <SlidersHorizontal />
          </button>
          {data.header_widgets.length > 0 && (
            <button
              className="ghost icon desktop-only"
              aria-label={prefs.hide_header_widgets ? "Show header widgets" : "Hide header widgets"}
              data-tip={prefs.hide_header_widgets ? "Show header widgets" : "Hide header widgets"}
              onClick={() => savePrefs({ hide_header_widgets: !prefs.hide_header_widgets }).catch(toast.error)}
            >
              {prefs.hide_header_widgets ? <Eye /> : <EyeOff />}
            </button>
          )}
        </div>
      )}

      {error && <div className="glass panel error-text">{error}</div>}

      {showHeader && (
        <div className="header-widgets">
          {data.header_widgets.map((w) => (
            <div className="relative" key={w.id}>
              <HeaderWidget widget={w} />
              {editing && (
                <button
                  className="ghost icon corner-btn"
                  aria-label="Edit widget"
                  data-tip="Edit widget"
                  onClick={() => setWidgetModal({ widget: w })}
                >
                  <Pencil />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {data.services.length === 0 && !editing && (
        <div className="glass panel">
          <EmptyState
            icon={<LayoutGrid />}
            title="No services yet"
            action={
              editor && (
                <>
                  <button
                    className="primary"
                    onClick={() => {
                      setEditing(true);
                      setServiceModal({});
                    }}
                  >
                    <Plus /> Add a service
                  </button>
                  <Link className="btn" to="/settings/import-export">
                    Import from Homepage
                  </Link>
                </>
              )
            }
          >
            {editor ? "Add the apps you run, or import your Homepage config." : "Ask an editor to add some."}
          </EmptyState>
        </div>
      )}

      {filtering && visibleCount === 0 && bookmarks.length === 0 && (
        <div className="glass panel">
          <EmptyState title="Nothing matches" action={<button onClick={() => setParams({}, { replace: true })}>Clear filters</button>}>
            No services match these filters.
          </EmptyState>
        </div>
      )}

      {editing ? (
        <DndContext
          sensors={sensors}
          collisionDetection={collision}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragEnd={onDragEnd}
          onDragCancel={() => setActiveId(null)}
        >
          <SortableContext items={groups.map((g) => sortId(g.id))} strategy={verticalListSortingStrategy}>
            {groups.map((g) => (
              <SortableGroup key={g.id} id={g.id}>
                {(handle) => groupBody(g, handle)}
              </SortableGroup>
            ))}
          </SortableContext>
          {ungrouped}
          <DragOverlay>
            {activeService ? <ServiceCard service={activeService} editing /> : null}
            {activeGroup ? (
              <div className="glass panel drag-ghost">
                <strong>{activeGroup.name}</strong>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      ) : (
        <>
          {groups.map((g) => {
            const items = ordered(containers[zoneId(g)] ?? []);
            if (items.length === 0) return null;
            return (
              <section className="group" key={g.id}>
                {groupBody(g)}
              </section>
            );
          })}
          {ungrouped}
        </>
      )}

      <BookmarkSection
        bookmarks={bookmarks}
        editing={editing && editor}
        onChanged={() => {
          reload();
        }}
      />

      {serviceModal && (
        <ServiceEditor
          service={serviceModal.service}
          groups={data.groups}
          defaultGroupId={serviceModal.groupId}
          onClose={() => setServiceModal(null)}
          onSaved={(s, opts) => {
            setServiceModal(null);
            reload();
            if (opts?.fromTemplate) nav(servicePath(s.slug));
          }}
          onDeleted={() => {
            setServiceModal(null);
            reload();
          }}
        />
      )}
      {widgetModal && (
        <WidgetEditor
          serviceId={null}
          widget={widgetModal.widget}
          onClose={() => setWidgetModal(null)}
          onSaved={() => {
            setWidgetModal(null);
            reload();
          }}
        />
      )}
      {groupModal && (
        <GroupEditor
          group={groupModal.group}
          onClose={() => setGroupModal(null)}
          onSaved={() => {
            setGroupModal(null);
            reload();
          }}
        />
      )}
      {customizing && <LayoutCustomizer data={data} onClose={() => setCustomizing(false)} />}
      {deleting && (
        <ConfirmDialog
          title={`Delete "${deleting.name}"?`}
          confirmLabel="Delete group"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await api.del(`/groups/${deleting.id}`);
            setDeleting(null);
            await reload();
          }}
        >
          Its services move to Ungrouped. Nothing else is deleted.
        </ConfirmDialog>
      )}
    </div>
  );
}
