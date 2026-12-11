import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BookOpen, Check, History, ListChecks, Pencil, Play, Plus, Workflow } from "lucide-react";
import {
  api,
  type Automation,
  type LibraryRecipe,
  type Monitor,
  type PveConnectionResources,
  type PveStorage,
  type Recipe,
  type RecipeRun,
  type RunTarget,
  type Schedule,
  type VaultItem,
} from "../../lib/api";
import { useServices } from "../../lib/services";
import { Dot, errMsg, usePoll } from "../../components/common";
import { Dialog, ConfirmDialog, EmptyState, Tabs, TimeAgo, useToast } from "../../ui";
import { GuestPicker, RecipeEditor, RunHistory, RunRecipeDialog, RunViewer, VariableFields, initialValues } from "../../components/Recipes";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const EVENTS: [string, string][] = [
  ["monitor.down", "Goes down"],
  ["monitor.warn", "Warning"],
  ["monitor.up", "Recovers"],
];
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const tagList = (s: string) =>
  s
    .split(/[;, ]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

function scheduleText(s: Schedule | Record<string, never>): string {
  if (!("hour" in s)) return "";
  const hour = new Date(2000, 0, 1, s.hour).toLocaleTimeString([], { hour: "numeric" });
  return `${s.frequency === "weekly" ? `${WEEKDAYS[s.weekday]}s` : "Every day"} at ${hour} (${s.timezone})`;
}

function summary(a: Automation, names: Map<number, string>, recipes: Recipe[]): string {
  const c = a.config as Record<string, string | number | string[] | null>;
  if (a.kind === "guest_backup") return `Back up ${c.kind} ${c.vmid} on ${c.node} to ${c.storage} · ${scheduleText(a.schedule)}`;
  if (a.kind === "recipe_on_new") {
    const r = recipes.find((x) => x.id === Number(c.recipe_id));
    return `Run ${r?.name ?? "a deleted recipe"} on each new guest tagged ${((c.tags as string[]) ?? []).join(" or ")}`;
  }
  if (a.kind === "recipe") {
    const r = recipes.find((x) => x.id === Number(c.recipe_id));
    const targets = (a.config.targets as RunTarget[] | undefined) ?? [];
    const tags = (a.config.tags as string[] | undefined) ?? [];
    const on = [...targets.map((t) => t.name || `${t.vmid}`), ...tags.map((t) => `tag ${t}`)].join(", ");
    return `Run ${r?.name ?? "a deleted recipe"} on ${on} · ${scheduleText(a.schedule)}`;
  }
  const scope = c.monitor_id ? "one monitor" : c.service_id ? (names.get(Number(c.service_id)) ?? "a service") : "any monitor";
  const when = ((c.events as string[]) ?? []).map((e) => EVENTS.find(([k]) => k === e)?.[1].toLowerCase()).join(", ");
  return `POST to ${c.url} when ${scope} ${when ? `(${when})` : ""}`;
}

const RUN_LABEL: Record<Automation["kind"], string> = {
  guest_backup: "Back up now",
  recipe: "Run now",
  recipe_on_new: "Check for new guests now",
  monitor_webhook: "Send a test event",
};

type Section = "recipes" | "rules" | "history";

/** Settings → Automations (admins): recipes (commands run on guests), scheduled rules, and the
 * history of recipe runs. */
export default function AutomationSettings() {
  const [params, setParams] = useSearchParams();
  const section = (["recipes", "rules", "history"].includes(params.get("tab") ?? "") ? params.get("tab") : "recipes") as Section;
  return (
    <>
      <Tabs<Section>
        label="Automations"
        value={section}
        onChange={(t) => setParams(t === "recipes" ? {} : { tab: t }, { replace: true })}
        items={[
          { id: "recipes", label: "Recipes", icon: <ListChecks /> },
          { id: "rules", label: "Schedules and rules", icon: <Workflow /> },
          { id: "history", label: "Run history", icon: <History /> },
        ]}
        className="mb-12"
      />
      {section === "recipes" && <RecipesPanel />}
      {section === "rules" && <RulesPanel />}
      {section === "history" && <HistoryPanel />}
    </>
  );
}

// --- recipes ----------------------------------------------------------------------------------

function RecipesPanel() {
  const toast = useToast();
  const [recipes, setRecipes] = useState<Recipe[] | null>(null);
  const [library, setLibrary] = useState<LibraryRecipe[]>([]);
  const [editing, setEditing] = useState<{ recipe?: Recipe } | null>(null);
  const [running, setRunning] = useState<Recipe | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    api
      .get<Recipe[]>("/recipes")
      .then(setRecipes)
      .catch((e) => setError(errMsg(e)));
    api
      .get<LibraryRecipe[]>("/recipes/library")
      .then(setLibrary)
      .catch(() => {});
  };
  useEffect(load, []);

  const add = async (keys: string[]) => {
    try {
      for (const k of keys) await api.post(`/recipes/library/${k}`);
      toast.success(keys.length === 1 ? "Recipe added" : `${keys.length} recipes added`);
      load();
    } catch (e) {
      toast.error(e);
    }
  };
  const notAdded = library.filter((l) => !l.added);

  return (
    <>
      <div className="glass panel">
        <div className="panel-head">
          <h3>Recipes</h3>
          <div className="grow" />
          <button onClick={() => setEditing({})}>
            <Plus /> New recipe
          </button>
        </div>
        <p className="subtle mt-0 fs-ui">
          A recipe is a list of steps the hub runs on a container or VM: update it, install Docker, join Tailscale. Run one from a guest's
          page, on several guests or every guest with a Proxmox tag, or on a schedule. Containers need command access, set up once per host
          in <Link to="/settings/proxmox">Settings › Proxmox</Link>; VMs use the QEMU guest agent.
        </p>
        {error && <div className="error-text">{error}</div>}
        {recipes && recipes.length === 0 && (
          <EmptyState
            icon={<ListChecks />}
            title="No recipes yet"
            action={
              notAdded.length > 0 && (
                <button className="primary" onClick={() => add(notAdded.map((l) => l.key))}>
                  <Plus /> Add all starter recipes
                </button>
              )
            }
          >
            Start with the starter recipes below, or write your own.
          </EmptyState>
        )}
        {recipes && recipes.length > 0 && (
          <table className="list">
            <tbody>
              {recipes.map((r) => (
                <tr key={r.id}>
                  <td>
                    <div className="strong">{r.name}</div>
                    <div className="faint fs-sm">
                      {r.steps.length} step{r.steps.length === 1 ? "" : "s"} ·{" "}
                      {r.applies_to === "lxc" ? "containers" : r.applies_to === "qemu" ? "VMs" : "containers and VMs"}
                      {r.variables.length ? ` · asks for ${r.variables.map((v) => v.label || v.name).join(", ")}` : ""}
                    </div>
                    {r.description && <div className="subtle fs-md">{r.description}</div>}
                  </td>
                  <td className="nowrap text-right">
                    <button onClick={() => setRunning(r)}>
                      <Play /> Run
                    </button>
                    <button className="ghost icon" aria-label={`Edit ${r.name}`} data-tip="Edit" onClick={() => setEditing({ recipe: r })}>
                      <Pencil />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="glass panel">
        <div className="panel-head">
          <h3>
            <BookOpen /> Starter recipes
          </h3>
          <div className="grow" />
          {notAdded.length > 1 && <button onClick={() => add(notAdded.map((l) => l.key))}>Add all</button>}
        </div>
        <p className="subtle mt-0 fs-md">
          Adding one makes your own copy to run and edit. They work on Debian and Ubuntu, and most on Alpine.
        </p>
        <table className="list">
          <tbody>
            {library.map((l) => (
              <tr key={l.key}>
                <td>
                  <div className="strong">{l.name}</div>
                  <div className="faint fs-sm">{l.description}</div>
                </td>
                <td className="nowrap text-right">
                  {l.added ? (
                    <span className="subtle fs-md">
                      <Check /> Added
                    </span>
                  ) : (
                    <button onClick={() => add([l.key])}>
                      <Plus /> Add
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editing && (
        <RecipeEditor
          recipe={editing.recipe}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
      {running && (
        <RunRecipeDialog
          recipe={running}
          onClose={() => setRunning(null)}
          onStarted={(b) => {
            setRunning(null);
            setViewing(b);
          }}
        />
      )}
      {viewing && <RunViewer batch={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

function HistoryPanel() {
  const [runs, setRuns] = useState<RecipeRun[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  usePoll(() => {
    api
      .get<RecipeRun[]>("/recipe-runs?limit=100")
      .then(setRuns)
      .catch(() => setRuns([]));
  }, 10000);
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Run history</h3>
      </div>
      <p className="subtle mt-0 fs-md">The last 500 recipe runs are kept, with their output.</p>
      {runs && <RunHistory runs={runs} onOpen={(r) => setOpen(r.id)} />}
      {open && <RunViewer runId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

// --- schedules and rules ----------------------------------------------------------------------

function RulesPanel() {
  const { data } = useServices();
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  useEffect(() => {
    api
      .get<Recipe[]>("/recipes")
      .then(setRecipes)
      .catch(() => {});
  }, []);
  const [rows, setRows] = useState<Automation[] | null>(null);
  const [modal, setModal] = useState<{ automation?: Automation } | null>(null);
  const [result, setResult] = useState<Record<number, { ok: boolean; message: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    api
      .get<Automation[]>("/automations")
      .then(setRows)
      .catch((e) => setError(errMsg(e)));
  };
  usePoll(load, 30000);
  const names = new Map((data?.services ?? []).map((s) => [s.id, s.name]));

  const run = async (a: Automation) => {
    try {
      const r = await api.post<{ ok: boolean; message: string }>(`/automations/${a.id}/run`);
      setResult((x) => ({ ...x, [a.id]: r }));
    } catch (e) {
      setResult((x) => ({ ...x, [a.id]: { ok: false, message: errMsg(e) } }));
    }
    load();
  };

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Automations</h3>
        <div className="grow" />
        <button onClick={() => setModal({})}>
          <Plus /> Add automation
        </button>
      </div>
      <p className="subtle mt-0 fs-ui">
        Small "when this, do that" rules: run a recipe or back up a Proxmox guest on a schedule, or call a URL when a monitor goes down or
        recovers (the same alerts notifications get, so maintenance and alert thresholds apply). Every run is in the audit log. For alerts
        to your phone, use Notifications instead.
      </p>
      {error && <div className="error-text">{error}</div>}
      {rows && rows.length === 0 && <EmptyState icon={<Workflow />}>No automations yet.</EmptyState>}
      {rows && rows.length > 0 && (
        <table className="list">
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} className={a.enabled ? undefined : "dimmed"}>
                <td className="w-20">
                  <Dot status={a.last_ok == null ? undefined : a.last_ok ? "up" : "down"} title={a.last_message ?? "not run yet"} />
                </td>
                <td>
                  <div className="strong">
                    {a.name} {!a.enabled && <span className="pill">off</span>}
                  </div>
                  <div className="faint fs-sm">{summary(a, names, recipes)}</div>
                </td>
                <td className="subtle fs-md">
                  {a.last_run_at ? (
                    <>
                      Last run <TimeAgo iso={a.last_run_at} />
                      {a.last_message && <div className={a.last_ok ? "faint" : "error-text"}>{a.last_message}</div>}
                    </>
                  ) : (
                    "Not run yet"
                  )}
                  {a.next_run_at && (
                    <div className="faint">
                      Next {new Date(a.next_run_at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}
                    </div>
                  )}
                  {result[a.id] && <div className={result[a.id].ok ? "" : "error-text"}>{result[a.id].message}</div>}
                </td>
                <td className="nowrap text-right">
                  <button className="ghost icon" aria-label={RUN_LABEL[a.kind]} data-tip={RUN_LABEL[a.kind]} onClick={() => run(a)}>
                    <Play />
                  </button>
                  <button className="ghost icon" aria-label="Edit" data-tip="Edit" onClick={() => setModal({ automation: a })}>
                    <Pencil />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {modal && (
        <AutomationEditor
          automation={modal.automation}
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

function ScheduleFields({ schedule, onChange: setSchedule }: { schedule: Schedule; onChange: (s: Schedule) => void }) {
  return (
    <>
      <label className="field">
        How often
        <select
          value={schedule.frequency}
          onChange={(e) => setSchedule({ ...schedule, frequency: e.target.value as Schedule["frequency"] })}
        >
          <option value="daily">Every day</option>
          <option value="weekly">Once a week</option>
        </select>
      </label>
      {schedule.frequency === "weekly" && (
        <label className="field">
          Day
          <select value={schedule.weekday} onChange={(e) => setSchedule({ ...schedule, weekday: Number(e.target.value) })}>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        Time
        <select value={schedule.hour} onChange={(e) => setSchedule({ ...schedule, hour: Number(e.target.value) })}>
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>
              {new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" })}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Time zone
        <input value={schedule.timezone} onChange={(e) => setSchedule({ ...schedule, timezone: e.target.value })} />
      </label>
    </>
  );
}

function AutomationEditor({ automation, onClose, onSaved }: { automation?: Automation; onClose: () => void; onSaved: () => void }) {
  const { data } = useServices();
  const cfg = (automation?.config ?? {}) as Record<string, unknown>;
  const [name, setName] = useState(automation?.name ?? "");
  const [kind, setKind] = useState<Automation["kind"]>(automation?.kind ?? "guest_backup");
  const [enabled, setEnabled] = useState(automation?.enabled ?? true);
  // guest backup
  const [guest, setGuest] = useState(cfg.vmid ? `${cfg.connection_id}|${cfg.node}|${cfg.kind}|${cfg.vmid}` : "");
  const [storage, setStorage] = useState(String(cfg.storage ?? ""));
  const [mode, setMode] = useState(String(cfg.mode ?? "snapshot"));
  const [schedule, setSchedule] = useState<Schedule>({
    ...{ frequency: "daily", hour: 3, weekday: 0, timezone: localZone() },
    ...((automation?.schedule ?? {}) as Partial<Schedule>),
  } as Schedule);
  const [inventory, setInventory] = useState<PveConnectionResources[]>([]);
  const [storages, setStorages] = useState<PveStorage[]>([]);
  // recipe
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [recipeId, setRecipeId] = useState<number | null>(cfg.recipe_id ? Number(cfg.recipe_id) : null);
  const [targets, setTargets] = useState<RunTarget[]>((cfg.targets as RunTarget[]) ?? []);
  const [tags, setTags] = useState<string[]>((cfg.tags as string[]) ?? []);
  const [newTags, setNewTags] = useState(((cfg.tags as string[]) ?? []).join(", "));
  const onNew = kind === "recipe_on_new";
  const isRecipe = kind === "recipe" || onNew;
  const [values, setValues] = useState<Record<string, string | { vault: number }>>(
    (cfg.variables as Record<string, string | { vault: number }>) ?? {},
  );
  const [opts, setOpts] = useState({
    snapshot: !!cfg.snapshot,
    rollback_on_failure: !!cfg.rollback_on_failure,
    start_stopped: !!cfg.start_stopped,
  });
  const [vault, setVault] = useState<VaultItem[] | null>(null);
  // webhook
  const [url, setUrl] = useState(String(cfg.url ?? ""));
  const [events, setEvents] = useState<string[]>((cfg.events as string[]) ?? ["monitor.down", "monitor.up"]);
  const [serviceId, setServiceId] = useState(cfg.service_id ? String(cfg.service_id) : "");
  const [monitorId, setMonitorId] = useState(cfg.monitor_id ? String(cfg.monitor_id) : "");
  const [headers, setHeaders] = useState("");
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    api
      .get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) => setInventory(r.connections))
      .catch(() => {});
    api
      .get<Monitor[]>("/monitors")
      .then(setMonitors)
      .catch(() => {});
    api
      .get<Recipe[]>("/recipes")
      .then(setRecipes)
      .catch(() => {});
    api
      .get<VaultItem[]>("/vault?type=password")
      .then(setVault)
      .catch(() => setVault([]));
  }, []);
  const recipe = recipes.find((r) => r.id === recipeId);
  const [cid, node] = guest.split("|");
  useEffect(() => {
    if (!cid || !node) return setStorages([]);
    api
      .get<PveStorage[]>(`/proxmox/${cid}/${encodeURIComponent(node)}/storage`)
      .then((r) => setStorages(r.filter((s) => s.content.split(",").includes("backup") && s.active !== 0)))
      .catch(() => setStorages([]));
  }, [cid, node]);

  const save = async () => {
    setError(null);
    let body: Record<string, unknown> = {
      name: name.trim() || (kind === "guest_backup" ? "Guest backup" : isRecipe ? (recipe?.name ?? "Recipe") : "Monitor webhook"),
      kind,
      enabled,
    };
    if (kind === "guest_backup") {
      const [c, n, k, v] = guest.split("|");
      body = { ...body, config: { connection_id: Number(c), node: n, kind: k, vmid: Number(v), storage, mode }, schedule };
    } else if (isRecipe) {
      const secretNames = new Set((recipe?.variables ?? []).filter((v) => v.secret).map((v) => v.name));
      const plain = Object.fromEntries(
        Object.entries(values).filter(([k, v]) => (typeof v === "object" ? true : !secretNames.has(k) && v !== "")),
      );
      const typed = Object.fromEntries(Object.entries(values).filter(([k, v]) => secretNames.has(k) && typeof v === "string" && v));
      body = {
        ...body,
        config: {
          recipe_id: recipeId,
          ...(onNew ? { tags: tagList(newTags) } : { targets, tags }),
          ...opts,
          rollback_on_failure: opts.snapshot && opts.rollback_on_failure,
          variables: plain,
        },
        ...(onNew ? {} : { schedule }),
        ...(Object.keys(typed).length ? { secrets: typed } : {}),
      };
    } else {
      let parsed: Record<string, string> | undefined;
      if (headers.trim()) {
        try {
          parsed = JSON.parse(headers);
        } catch {
          setError('Headers must be JSON, like {"Authorization": "Bearer …"}');
          return;
        }
      }
      body = {
        ...body,
        config: {
          url: url.trim(),
          events,
          service_id: serviceId ? Number(serviceId) : null,
          monitor_id: monitorId ? Number(monitorId) : null,
        },
        ...(parsed !== undefined ? { headers: parsed } : {}),
      };
    }
    try {
      if (automation) await api.put(`/automations/${automation.id}`, body);
      else await api.post("/automations", body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const guests = inventory.flatMap((c) => c.guests.filter((g) => g.vmid != null && !g.template).map((g) => ({ c, g })));
  const scopedMonitors = monitors.filter((m) => !serviceId || m.service_id === Number(serviceId));
  const ok =
    kind === "guest_backup"
      ? !!guest && !!storage
      : kind === "recipe"
        ? !!recipe && (targets.length > 0 || tags.length > 0)
        : onNew
          ? !!recipe && tagList(newTags).length > 0
          : /^https?:\/\/\S+$/.test(url.trim()) && events.length > 0;

  return (
    <Dialog title={automation ? `Edit ${automation.name}` : "Add automation"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            What it does
            <select value={kind} disabled={!!automation} onChange={(e) => setKind(e.target.value as Automation["kind"])}>
              <option value="recipe">Run a recipe on a schedule</option>
              <option value="recipe_on_new">Run a recipe on each new tagged guest</option>
              <option value="guest_backup">Back up a Proxmox guest on a schedule</option>
              <option value="monitor_webhook">Call a URL when a monitor alerts</option>
            </select>
          </label>
          <label className="field">
            Name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={
                kind === "guest_backup"
                  ? "Nightly Plex backup"
                  : kind === "recipe"
                    ? "Weekly updates"
                    : onNew
                      ? "Set up new Docker CTs"
                      : "Tell Home Assistant"
              }
              maxLength={128}
            />
          </label>
        </div>

        {isRecipe ? (
          <div className="stack">
            <label className="field">
              Recipe
              <select
                value={recipeId ?? ""}
                onChange={(e) => {
                  const r = recipes.find((x) => x.id === Number(e.target.value));
                  setRecipeId(r?.id ?? null);
                  setValues(r ? initialValues(r.variables) : {});
                }}
              >
                <option value="">Choose…</option>
                {recipes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              {!recipes.length && <span className="field-help">Add a recipe on the Recipes tab first.</span>}
            </label>
            {recipe && (
              <>
                {onNew ? (
                  <label className="field">
                    Guests with any of these tags
                    <input value={newTags} placeholder="docker" onChange={(e) => setNewTags(e.target.value)} />
                    <span className="field-help">
                      The hub looks for new guests every two minutes. Guests that already exist when you save are left alone; tag a guest
                      when you create it (the new container wizard can) and the recipe runs once it&rsquo;s up.
                    </span>
                  </label>
                ) : (
                  <GuestPicker
                    inventory={inventory}
                    targets={targets}
                    tags={tags}
                    appliesTo={recipe.applies_to}
                    onChange={(t, g) => {
                      setTargets(t);
                      setTags(g);
                    }}
                  />
                )}
                <VariableFields
                  variables={recipe.variables}
                  values={values}
                  onChange={setValues}
                  vault={vault}
                  storedSecrets={automation?.secrets_set ?? []}
                />
                <div className="stack gap-6">
                  <label className="check">
                    <input type="checkbox" checked={opts.snapshot} onChange={(e) => setOpts({ ...opts, snapshot: e.target.checked })} />{" "}
                    Take a snapshot first
                  </label>
                  {opts.snapshot && (
                    <label className="check indent">
                      <input
                        type="checkbox"
                        checked={opts.rollback_on_failure}
                        onChange={(e) => setOpts({ ...opts, rollback_on_failure: e.target.checked })}
                      />{" "}
                      Roll back automatically if a step fails
                    </label>
                  )}
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={opts.start_stopped}
                      onChange={(e) => setOpts({ ...opts, start_stopped: e.target.checked })}
                    />{" "}
                    Start stopped guests
                  </label>
                </div>
              </>
            )}
            <div className="form-grid">
              {!onNew && <ScheduleFields schedule={schedule} onChange={setSchedule} />}
              <div className="field-help full">
                Each guest's run, with its output, is in Run history. Secret values typed here are stored encrypted; vault items are read
                when it runs. Snapshots taken by scheduled runs are kept until you delete them.
              </div>
            </div>
          </div>
        ) : kind === "guest_backup" ? (
          <div className="form-grid">
            <label className="field">
              Guest
              <select
                value={guest}
                onChange={(e) => {
                  setGuest(e.target.value);
                  setStorage("");
                }}
              >
                <option value="">Choose…</option>
                {guests.map(({ c, g }) => (
                  <option key={`${c.id}-${g.vmid}`} value={`${c.id}|${g.node}|${g.type}|${g.vmid}`}>
                    {g.name ?? g.vmid} ({g.type} {g.vmid} on {g.node}
                    {inventory.length > 1 ? `, ${c.name}` : ""})
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Backup storage
              {storages.length ? (
                <select value={storage} onChange={(e) => setStorage(e.target.value)}>
                  <option value="">Choose…</option>
                  {storages.map((s) => (
                    <option key={s.storage} value={s.storage}>
                      {s.storage}
                    </option>
                  ))}
                </select>
              ) : (
                <input value={storage} onChange={(e) => setStorage(e.target.value)} placeholder="local" />
              )}
            </label>
            <label className="field">
              Mode
              <select value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="snapshot">Snapshot (no downtime)</option>
                <option value="suspend">Suspend</option>
                <option value="stop">Stop</option>
              </select>
            </label>
            <ScheduleFields schedule={schedule} onChange={setSchedule} />
            <div className="field-help full">
              Needs VM.Backup and Datastore.AllocateSpace for the hub's Proxmox token. Keeping old backups is up to the storage's retention
              settings in Proxmox.
            </div>
          </div>
        ) : (
          <div className="form-grid">
            <label className="field full">
              URL
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://homeassistant.lan:8123/api/webhook/…" />
            </label>
            <div className="field full">
              When the monitor
              <div className="row gap-14">
                {EVENTS.map(([k, label]) => (
                  <label key={k} className="check">
                    <input
                      type="checkbox"
                      checked={events.includes(k)}
                      onChange={() => setEvents((ev) => (ev.includes(k) ? ev.filter((x) => x !== k) : [...ev, k]))}
                    />{" "}
                    {label}
                  </label>
                ))}
              </div>
            </div>
            <label className="field">
              Service
              <select
                value={serviceId}
                onChange={(e) => {
                  setServiceId(e.target.value);
                  setMonitorId("");
                }}
              >
                <option value="">Any service</option>
                {(data?.services ?? [])
                  .slice()
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field">
              Monitor
              <select value={monitorId} onChange={(e) => setMonitorId(e.target.value)}>
                <option value="">Any of its monitors</option>
                {scopedMonitors.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field full">
              Headers (JSON, optional, kept encrypted)
              <textarea
                className="code"
                rows={2}
                value={headers}
                onChange={(e) => setHeaders(e.target.value)}
                placeholder={
                  automation?.headers_set.length
                    ? `Set: ${automation.headers_set.join(", ")}. Leave blank to keep, {} to clear.`
                    : '{"Authorization": "Bearer …"}'
                }
              />
            </label>
            <div className="field-help full">
              The hub POSTs JSON: {"{"}event, title, message, severity, monitor, service, time{"}"}. Use it to drive Home Assistant, n8n or
              Node-RED.
            </div>
          </div>
        )}

        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> On
        </label>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          {automation && (
            <button className="danger" onClick={() => setDeleting(true)}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!ok} onClick={save}>
            Save
          </button>
        </div>
      </div>
      {deleting && automation && (
        <ConfirmDialog
          title={`Delete ${automation.name}?`}
          confirmLabel="Delete automation"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api.del(`/automations/${automation.id}`);
            setDeleting(false);
            onSaved();
          }}
        >
          It stops running. {automation.kind === "guest_backup" ? "Backups it already made stay in Proxmox." : ""}
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
