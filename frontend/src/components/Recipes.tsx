import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, Ban, KeyRound, ListChecks, Play, Plus, RotateCcw, Terminal, Trash2, X } from "lucide-react";
import {
  api,
  type CommandAccess,
  type HostAction,
  type PveConnectionResources,
  type Recipe,
  type RecipeRun,
  type RecipeRunDetail,
  type RecipeStep,
  type RecipeVariable,
  type RunStatus,
  type RunTarget,
  type VaultItem,
} from "../lib/api";
import { errMsg } from "../lib/hooks";
import { Dot } from "./common";
import { Dialog, EmptyState, TimeAgo, useConfirm, useToast } from "../ui";

// --- shared bits ------------------------------------------------------------------------------

export const STATUS_DOT: Record<RunStatus, string> = {
  queued: "unknown",
  running: "warn busy",
  ok: "up",
  failed: "down",
  cancelled: "paused",
};
const STATUS_WORD: Record<RunStatus, string> = {
  queued: "Waiting",
  running: "Running",
  ok: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};
const HOST_ACTIONS: { id: HostAction; label: string; help: string }[] = [
  {
    id: "docker-ready",
    label: "Turn on Docker features",
    help: "Sets nesting (and keyctl on unprivileged containers), keeping the container's other features. Restart afterwards.",
  },
  {
    id: "tun-device",
    label: "Pass through /dev/net/tun",
    help: "For Tailscale and WireGuard inside the container. Restart afterwards.",
  },
];
const APPLIES: Record<Recipe["applies_to"], string> = { any: "Containers and VMs", lxc: "Containers only", qemu: "VMs only" };

export function RunDot({ status }: { status: RunStatus }) {
  return <Dot status={STATUS_DOT[status]} title={STATUS_WORD[status]} />;
}

function guestLabel(r: { guest_name: string; vmid: number; kind: string }) {
  return `${r.guest_name || r.vmid} (${r.kind === "lxc" ? "CT" : "VM"} ${r.vmid})`;
}

function stepSummary(s: RecipeStep): string {
  if (s.type === "restart") return "Restart the guest";
  if (s.type === "host") return HOST_ACTIONS.find((a) => a.id === s.action)?.label ?? "Container change";
  const first = (s.run ?? "").split("\n").find((l) => l.trim() && !l.trim().startsWith("#") && l.trim() !== "set -e");
  return first ? first.trim().slice(0, 80) : "Shell commands";
}

/** Terminal output as lines: a carriage return (progress bars) overwrites the line it's on. */
function renderLog(log: string): string {
  return log
    .split("\n")
    .map((line) => {
      const i = line.lastIndexOf("\r", line.length - 2);
      return i >= 0 ? line.slice(i + 1) : line.replace(/\r$/, "");
    })
    .join("\n");
}

// --- the run viewer ---------------------------------------------------------------------------

/** Live view of a batch (one run per guest): pick a guest on the left, its output on the right. */
export function RunViewer({ batch, runId, onClose }: { batch?: string; runId?: number; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [runs, setRuns] = useState<RecipeRun[]>([]);
  const [selected, setSelected] = useState<number | undefined>(runId);
  const [detail, setDetail] = useState<RecipeRunDetail | null>(null);
  const [log, setLog] = useState("");
  const offset = useRef(0);
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // The batch's runs.
  useEffect(() => {
    let stop = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const rows = batch
          ? await api.get<RecipeRun[]>(`/recipe-runs?batch=${batch}&limit=200`)
          : runId
            ? [await api.get<RecipeRun>(`/recipe-runs/${runId}?offset=999999999`)]
            : [];
        if (stop) return;
        rows.sort((a, b) => a.id - b.id);
        setRuns(rows);
        setSelected((s) => s ?? rows[0]?.id);
        if (rows.some((r) => r.status === "queued" || r.status === "running")) timer = window.setTimeout(tick, 2000);
      } catch {
        if (!stop) timer = window.setTimeout(tick, 4000);
      }
    };
    tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [batch, runId]);

  // The selected run's output, fetched from where we left off.
  useEffect(() => {
    if (!selected) return;
    let stop = false;
    let timer: number | undefined;
    offset.current = 0;
    setLog("");
    setDetail(null);
    stick.current = true;
    const tick = async () => {
      try {
        const d = await api.get<RecipeRunDetail>(`/recipe-runs/${selected}?offset=${offset.current}`);
        if (stop) return;
        offset.current = d.log_size;
        if (d.log) setLog((l) => l + d.log);
        setDetail(d);
        setRuns((rs) => rs.map((r) => (r.id === d.id ? { ...r, ...d } : r)));
        if (d.status === "queued" || d.status === "running") timer = window.setTimeout(tick, 1000);
      } catch {
        if (!stop) timer = window.setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [selected]);

  useEffect(() => {
    if (stick.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [log]);

  const run = detail ?? runs.find((r) => r.id === selected);
  const active = run && (run.status === "queued" || run.status === "running");
  const name = runs[0]?.recipe_name ?? detail?.recipe_name ?? "Recipe";
  const done = runs.filter((r) => r.status === "ok").length;

  const act = async (what: "cancel" | "rollback" | "forget") => {
    if (!run) return;
    if (what === "rollback") {
      const ok = await confirm({
        title: `Roll ${run.guest_name || run.vmid} back?`,
        message: `It goes back to snapshot ${run.snapshot}, taken just before this run, and starts again. Anything changed since is lost.`,
        confirmLabel: "Roll back",
        danger: true,
      });
      if (!ok) return;
    }
    try {
      if (what === "cancel") await api.post(`/recipe-runs/${run.id}/cancel`);
      if (what === "rollback") await api.post(`/recipe-runs/${run.id}/rollback`);
      if (what === "forget") await api.del(`/recipe-runs/${run.id}/snapshot`);
      toast.success(what === "cancel" ? "Cancelling…" : what === "rollback" ? "Rolling back" : "Snapshot deleted");
      const d = await api.get<RecipeRunDetail>(`/recipe-runs/${run.id}?offset=${offset.current}`);
      setDetail(d);
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <Dialog title={name} onClose={onClose} wide className="run-viewer">
      <div className="run-layout">
        {runs.length > 1 && (
          <div className="run-guests" role="listbox" aria-label="Guests">
            <div className="faint fs-sm">
              {done} of {runs.length} done
            </div>
            {runs.map((r) => (
              <button
                key={r.id}
                role="option"
                aria-selected={r.id === selected}
                className={`ghost run-guest ${r.id === selected ? "on" : ""}`}
                onClick={() => setSelected(r.id)}
              >
                <RunDot status={r.status} />
                <span className="grow truncate">{r.guest_name || r.vmid}</span>
                <span className="faint fs-sm">
                  {r.status === "running" ? `${r.step}/${r.step_count}` : STATUS_WORD[r.status].toLowerCase()}
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="run-main">
          {run && (
            <div className="row wrap">
              <RunDot status={run.status} />
              <span className="strong">{guestLabel(run)}</span>
              <span className="subtle fs-md">
                {active ? `Step ${Math.min(run.step + 1, run.step_count)} of ${run.step_count}` : run.message || STATUS_WORD[run.status]}
              </span>
              <div className="grow" />
              {active && (
                <button onClick={() => act("cancel")}>
                  <Ban /> Cancel
                </button>
              )}
              {!active && run.snapshot && !run.rolled_back && (
                <>
                  <button onClick={() => act("rollback")} data-tip={`Back to ${run.snapshot}`}>
                    <RotateCcw /> Roll back
                  </button>
                  <button className="ghost" onClick={() => act("forget")} data-tip="Delete the snapshot taken before the run">
                    <Trash2 /> Delete snapshot
                  </button>
                </>
              )}
            </div>
          )}
          {run && run.step_count > 0 && (
            <div className="run-progress" aria-hidden="true">
              <span style={{ width: `${(100 * run.step) / run.step_count}%` }} />
            </div>
          )}
          <pre
            className="run-log"
            ref={pre}
            tabIndex={0}
            aria-label="Output"
            aria-live="off"
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
          >
            {log ? renderLog(log) : active ? "Waiting for output…" : run ? "No output." : "Loading…"}
          </pre>
          {run?.snapshot && !active && !run.rolled_back && (
            <div className="faint fs-sm">
              Snapshot {run.snapshot} is kept until you delete it here or in Proxmox. Roll back if the guest isn't right.
            </div>
          )}
          {run?.rolled_back && <div className="faint fs-sm">Rolled back to {run.snapshot}.</div>}
        </div>
      </div>
    </Dialog>
  );
}

// --- run history ------------------------------------------------------------------------------

export function RunHistory({ runs, onOpen, showGuest = true }: { runs: RecipeRun[]; onOpen: (r: RecipeRun) => void; showGuest?: boolean }) {
  if (!runs.length) return <div className="faint fs-md">No runs yet.</div>;
  return (
    <table className="list run-history">
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} className="clickable" onClick={() => onOpen(r)}>
            <td className="w-20">
              <RunDot status={r.status} />
            </td>
            <td>
              <div className="strong">{r.recipe_name}</div>
              <div className="faint fs-sm truncate">{r.message || STATUS_WORD[r.status]}</div>
            </td>
            {showGuest && <td className="subtle fs-md">{guestLabel(r)}</td>}
            <td className="subtle fs-md nowrap">
              <TimeAgo iso={r.created_at} />
              <div className="faint fs-sm">{r.trigger === "schedule" ? "on schedule" : r.user ? `by ${r.user}` : ""}</div>
            </td>
            <td className="text-right">
              <button
                className="ghost icon"
                aria-label="Show output"
                data-tip="Show output"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpen(r);
                }}
              >
                <Terminal />
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// --- starting a run ---------------------------------------------------------------------------

type VarValue = string | { vault: number };

export function VariableFields({
  variables,
  values,
  onChange,
  vault,
  storedSecrets = [],
}: {
  variables: RecipeVariable[];
  values: Record<string, VarValue>;
  onChange: (v: Record<string, VarValue>) => void;
  vault: VaultItem[] | null;
  storedSecrets?: string[];
}) {
  if (!variables.length) return null;
  return (
    <div className="form-grid">
      {variables.map((v) => {
        const value = values[v.name];
        const fromVault = typeof value === "object";
        return (
          <div key={v.name} className="field">
            <span>
              {v.label || v.name}
              {!v.required && <span className="faint"> (optional)</span>}
            </span>
            {fromVault ? (
              <select
                aria-label={`${v.label || v.name} from the vault`}
                value={value.vault}
                onChange={(e) => onChange({ ...values, [v.name]: { vault: Number(e.target.value) } })}
              >
                {(vault ?? []).map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                    {i.username ? ` (${i.username})` : ""}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={v.secret ? "password" : "text"}
                autoComplete={v.secret ? "new-password" : "off"}
                value={typeof value === "string" ? value : ""}
                placeholder={v.secret && storedSecrets.includes(v.name) ? "Stored, leave blank to keep" : v.default}
                onChange={(e) => onChange({ ...values, [v.name]: e.target.value })}
              />
            )}
            <span className="field-help row">
              <span className="grow">{v.help}</span>
              {vault && vault.length > 0 && (
                <button
                  type="button"
                  className="link"
                  onClick={() => onChange({ ...values, [v.name]: fromVault ? "" : { vault: vault[0].id } })}
                >
                  <KeyRound /> {fromVault ? "Type it" : "From vault"}
                </button>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function initialValues(vars: RecipeVariable[]): Record<string, VarValue> {
  return Object.fromEntries(vars.map((v) => [v.name, v.secret ? "" : v.default]));
}

function missing(vars: RecipeVariable[], values: Record<string, VarValue>, storedSecrets: string[] = []): string[] {
  return vars
    .filter((v) => v.required && !v.default && !(v.secret && storedSecrets.includes(v.name)))
    .filter((v) => {
      const x = values[v.name];
      return typeof x === "string" ? !x.trim() : !x;
    })
    .map((v) => v.label || v.name);
}

/** Guests and tags to run on. */
export function GuestPicker({
  inventory,
  targets,
  tags,
  onChange,
  appliesTo,
}: {
  inventory: PveConnectionResources[];
  targets: RunTarget[];
  tags: string[];
  onChange: (targets: RunTarget[], tags: string[]) => void;
  appliesTo: Recipe["applies_to"];
}) {
  const [q, setQ] = useState("");
  const all = inventory.flatMap((c) =>
    c.guests
      .filter((g) => g.vmid != null && !g.template && (appliesTo === "any" || g.type === appliesTo))
      .map((g) => ({ c, g, key: `${c.id}:${g.vmid}` })),
  );
  const allTags = [
    ...new Set(
      all.flatMap(({ g }) =>
        (g.tags ?? "")
          .split(/[;,]/)
          .map((t) => t.trim())
          .filter(Boolean),
      ),
    ),
  ].sort();
  const picked = new Set(targets.map((t) => `${t.connection_id}:${t.vmid}`));
  const shown = all.filter(({ g }) => !q || `${g.name} ${g.vmid} ${g.tags ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  const toggle = (c: PveConnectionResources, g: (typeof all)[number]["g"]) => {
    const key = `${c.id}:${g.vmid}`;
    onChange(
      picked.has(key)
        ? targets.filter((t) => `${t.connection_id}:${t.vmid}` !== key)
        : [...targets, { connection_id: c.id, node: g.node, kind: g.type as "lxc" | "qemu", vmid: g.vmid!, name: g.name }],
      tags,
    );
  };
  return (
    <div className="stack gap-8">
      {allTags.length > 0 && (
        <div className="field">
          <span>Every guest tagged</span>
          <div className="row wrap gap-6">
            {allTags.map((t) => (
              <button
                key={t}
                type="button"
                className={`chip ${tags.includes(t) ? "on" : ""}`}
                aria-pressed={tags.includes(t)}
                onClick={() => onChange(targets, tags.includes(t) ? tags.filter((x) => x !== t) : [...tags, t])}
              >
                {t}
              </button>
            ))}
          </div>
          <span className="field-help">Tags are read from Proxmox when the run starts, so new guests with the tag are included.</span>
        </div>
      )}
      <div className="field">
        <span>Or pick guests</span>
        <input type="search" placeholder="Filter by name, ID or tag" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="guest-pick" role="group" aria-label="Guests">
          {shown.map(({ c, g, key }) => (
            <label key={key} className="check">
              <input type="checkbox" checked={picked.has(key)} onChange={() => toggle(c, g)} />
              <Dot status={g.status} />
              <span className="grow truncate">{g.name ?? g.vmid}</span>
              <span className="faint fs-sm">
                {g.type === "lxc" ? "CT" : "VM"} {g.vmid}
                {inventory.length > 1 ? ` · ${c.name}` : ""}
              </span>
            </label>
          ))}
          {!shown.length && <div className="faint fs-md">No guests match.</div>}
        </div>
      </div>
    </div>
  );
}

function useVault(): VaultItem[] | null {
  const [items, setItems] = useState<VaultItem[] | null>(null);
  useEffect(() => {
    api
      .get<VaultItem[]>("/vault?type=password")
      .then(setItems)
      .catch(() => setItems([]));
  }, []);
  return items;
}

/** Command access missing on a connection that one of the targets needs. */
function useAccessGaps(targets: RunTarget[], recipe: Recipe | undefined): { id: number; name: string }[] {
  const [gaps, setGaps] = useState<{ id: number; name: string }[]>([]);
  const ids = [...new Set(targets.filter((t) => t.kind === "lxc").map((t) => t.connection_id))].join(",");
  useEffect(() => {
    if (!ids || !recipe) return setGaps([]);
    Promise.all(
      ids.split(",").map((id) =>
        api
          .get<CommandAccess>(`/command-access/${id}`)
          .then((a) => (a.enabled ? null : { id: Number(id), name: "" }))
          .catch(() => null),
      ),
    ).then((r) => setGaps(r.filter((x): x is { id: number; name: string } => !!x)));
  }, [ids, recipe]);
  return gaps;
}

/** Pick a recipe (when started from a guest) or guests (when started from a recipe), fill in
 * variables and options, and start. */
export function RunRecipeDialog({
  recipe: fixedRecipe,
  targets: fixedTargets,
  onClose,
  onStarted,
}: {
  recipe?: Recipe;
  targets?: RunTarget[];
  onClose: () => void;
  onStarted: (batch: string) => void;
}) {
  const [recipes, setRecipes] = useState<Recipe[] | null>(fixedRecipe ? [fixedRecipe] : null);
  const [recipeId, setRecipeId] = useState<number | null>(fixedRecipe?.id ?? null);
  const [inventory, setInventory] = useState<PveConnectionResources[]>([]);
  const [targets, setTargets] = useState<RunTarget[]>(fixedTargets ?? []);
  const [tags, setTags] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, VarValue>>(fixedRecipe ? initialValues(fixedRecipe.variables) : {});
  const [opts, setOpts] = useState({ snapshot: true, rollback_on_failure: false, start_stopped: false });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const vault = useVault();

  useEffect(() => {
    if (!fixedRecipe)
      api
        .get<Recipe[]>("/recipes")
        .then(setRecipes)
        .catch((e) => setError(errMsg(e)));
    if (!fixedTargets)
      api
        .get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
        .then((r) => setInventory(r.connections))
        .catch((e) => setError(errMsg(e)));
  }, [fixedRecipe, fixedTargets]);

  const kinds = new Set((fixedTargets ?? []).map((t) => t.kind));
  const usable = (recipes ?? []).filter((r) => r.applies_to === "any" || !fixedTargets || [...kinds].every((k) => k === r.applies_to));
  const recipe = usable.find((r) => r.id === recipeId);
  const gaps = useAccessGaps(targets, recipe);
  const lacking = recipe ? missing(recipe.variables, values) : [];
  const where = fixedTargets?.length === 1 ? fixedTargets[0].name || `guest ${fixedTargets[0].vmid}` : null;

  const start = async () => {
    if (!recipe) return;
    setBusy(true);
    setError(null);
    try {
      const vars = Object.fromEntries(Object.entries(values).filter(([, v]) => (typeof v === "string" ? v !== "" : true)));
      const r = await api.post<{ batch: string }>(`/recipes/${recipe.id}/run`, {
        targets,
        tags,
        variables: vars,
        ...opts,
        rollback_on_failure: opts.snapshot && opts.rollback_on_failure,
      });
      onStarted(r.batch);
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={where ? `Run a recipe on ${where}` : recipe ? `Run ${recipe.name}` : "Run a recipe"} onClose={onClose} wide>
      <div className="stack">
        {!fixedRecipe && (
          <div className="field">
            <span>Recipe</span>
            {recipes && !usable.length ? (
              <EmptyState icon={<ListChecks />} title="No recipes yet">
                Add starter recipes, or write your own, in <Link to="/settings/automations">Settings › Automations</Link>.
              </EmptyState>
            ) : (
              <div className="recipe-pick" role="radiogroup" aria-label="Recipe">
                {usable.map((r) => (
                  <label key={r.id} className={`recipe-option ${r.id === recipeId ? "on" : ""}`}>
                    <input
                      type="radio"
                      name="recipe"
                      checked={r.id === recipeId}
                      onChange={() => {
                        setRecipeId(r.id);
                        setValues(initialValues(r.variables));
                      }}
                    />
                    <span className="strong">{r.name}</span>
                    <span className="faint fs-sm">
                      {r.steps.length} step{r.steps.length === 1 ? "" : "s"}
                      {r.description ? ` · ${r.description}` : ""}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}

        {recipe && (
          <>
            {!fixedTargets && (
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
            <ol className="step-preview">
              {recipe.steps.map((s, i) => (
                <li key={i}>
                  <span className="strong">{s.name}</span>
                  {s.type !== "run" && <span className="faint fs-sm"> · {stepSummary(s)}</span>}
                </li>
              ))}
            </ol>
            <VariableFields variables={recipe.variables} values={values} onChange={setValues} vault={vault} />
            <div className="stack gap-6">
              <label className="check">
                <input type="checkbox" checked={opts.snapshot} onChange={(e) => setOpts({ ...opts, snapshot: e.target.checked })} /> Take a
                snapshot first
              </label>
              {opts.snapshot && (
                <label className="check indent">
                  <input
                    type="checkbox"
                    checked={opts.rollback_on_failure}
                    onChange={(e) => setOpts({ ...opts, rollback_on_failure: e.target.checked })}
                  />{" "}
                  Roll back to it automatically if a step fails
                </label>
              )}
              <label className="check">
                <input
                  type="checkbox"
                  checked={opts.start_stopped}
                  onChange={(e) => setOpts({ ...opts, start_stopped: e.target.checked })}
                />{" "}
                Start the guest if it's stopped
              </label>
            </div>
            {gaps.length > 0 && (
              <div className="callout warn">
                Containers need command access, which isn't set up yet. <Link to="/settings/proxmox">Set it up in Settings › Proxmox</Link>{" "}
                (one paste on the Proxmox host).
              </div>
            )}
          </>
        )}
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          {lacking.length > 0 && <span className="faint fs-md">Needs {lacking.join(", ")}</span>}
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary"
            disabled={!recipe || busy || lacking.length > 0 || (!targets.length && !tags.length) || gaps.length > 0}
            onClick={start}
          >
            <Play /> Run
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// --- the recipe editor ------------------------------------------------------------------------

const NEW_STEP: RecipeStep = { name: "", type: "run", run: "" };

export function RecipeEditor({ recipe, onClose, onSaved }: { recipe?: Recipe; onClose: () => void; onSaved: (r: Recipe) => void }) {
  const confirm = useConfirm();
  const [f, setF] = useState({
    name: recipe?.name ?? "",
    description: recipe?.description ?? "",
    applies_to: recipe?.applies_to ?? ("any" as Recipe["applies_to"]),
  });
  const [steps, setSteps] = useState<RecipeStep[]>(recipe?.steps.length ? recipe.steps : [{ ...NEW_STEP, name: "Step 1" }]);
  const [vars, setVars] = useState<RecipeVariable[]>(recipe?.variables ?? []);
  const [error, setError] = useState<string | null>(null);

  const setStep = (i: number, s: Partial<RecipeStep>) => setSteps((xs) => xs.map((x, j) => (j === i ? { ...x, ...s } : x)));
  const move = (i: number, d: -1 | 1) =>
    setSteps((xs) => {
      const out = xs.slice();
      [out[i], out[i + d]] = [out[i + d], out[i]];
      return out;
    });
  const setVar = (i: number, v: Partial<RecipeVariable>) => setVars((xs) => xs.map((x, j) => (j === i ? { ...x, ...v } : x)));

  const save = async () => {
    setError(null);
    const body = {
      ...f,
      name: f.name.trim(),
      steps: steps.map((s, i) => ({ ...s, name: s.name.trim() || `Step ${i + 1}` })),
      variables: vars.map((v) => ({ ...v, name: v.name.trim().toUpperCase() })),
    };
    try {
      const saved = recipe ? await api.put<Recipe>(`/recipes/${recipe.id}`, body) : await api.post<Recipe>("/recipes", body);
      onSaved(saved);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (!recipe) return;
    const ok = await confirm({
      title: `Delete ${recipe.name}?`,
      message: "Its run history stays. Scheduled automations that use it stop working.",
      confirmLabel: "Delete recipe",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/recipes/${recipe.id}`);
      onSaved(recipe);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title={recipe ? `Edit ${recipe.name}` : "New recipe"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Name
            <input
              value={f.name}
              maxLength={128}
              placeholder="Set up a Docker host"
              onChange={(e) => setF({ ...f, name: e.target.value })}
            />
          </label>
          <label className="field">
            Runs on
            <select value={f.applies_to} onChange={(e) => setF({ ...f, applies_to: e.target.value as Recipe["applies_to"] })}>
              {Object.entries(APPLIES).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className="field full">
            Description
            <input value={f.description} maxLength={2000} onChange={(e) => setF({ ...f, description: e.target.value })} />
          </label>
        </div>

        <div className="section-label">Steps</div>
        <div className="field-help mt-0">
          Shell steps run as root inside the guest, with bash when it has it. Every step can use <code>hub_install</code> <i>packages</i>{" "}
          (apt, apk or dnf), <code>hub_os</code> (debian, ubuntu, alpine…), <code>$HUB_GUEST_NAME</code> and <code>$HUB_VMID</code>, plus
          your variables. A step fails when its last command fails; start it with <code>set -e</code> to stop at the first error.
        </div>
        <ol className="step-editor">
          {steps.map((s, i) => (
            <li key={i} className="glass-inset">
              <div className="row">
                <span className="step-no">{i + 1}</span>
                <input
                  aria-label={`Step ${i + 1} name`}
                  className="grow"
                  value={s.name}
                  placeholder={`Step ${i + 1}`}
                  onChange={(e) => setStep(i, { name: e.target.value })}
                />
                <select
                  aria-label={`Step ${i + 1} type`}
                  value={s.type}
                  onChange={(e) => {
                    const type = e.target.value as RecipeStep["type"];
                    setStep(i, type === "host" ? { type, action: s.action ?? "docker-ready" } : { type });
                  }}
                >
                  <option value="run">Shell commands</option>
                  <option value="host">Container change (on the host)</option>
                  <option value="restart">Restart the guest</option>
                </select>
                <button className="ghost icon" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp />
                </button>
                <button className="ghost icon" aria-label="Move down" disabled={i === steps.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown />
                </button>
                <button
                  className="ghost icon"
                  aria-label="Remove step"
                  disabled={steps.length === 1}
                  onClick={() => setSteps((xs) => xs.filter((_, j) => j !== i))}
                >
                  <X />
                </button>
              </div>
              {s.type === "run" && (
                <textarea
                  className="code"
                  aria-label={`Step ${i + 1} commands`}
                  rows={Math.min(14, Math.max(3, (s.run ?? "").split("\n").length + 1))}
                  spellCheck={false}
                  value={s.run ?? ""}
                  placeholder={"set -e\nhub_install curl\ncurl -fsSL https://get.docker.com | sh"}
                  onChange={(e) => setStep(i, { run: e.target.value })}
                />
              )}
              {s.type === "host" && (
                <div className="stack gap-6">
                  <select
                    aria-label={`Step ${i + 1} change`}
                    value={s.action ?? "docker-ready"}
                    onChange={(e) => setStep(i, { action: e.target.value as HostAction })}
                  >
                    {HOST_ACTIONS.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                  <span className="field-help">
                    {HOST_ACTIONS.find((a) => a.id === (s.action ?? "docker-ready"))?.help} Skipped on VMs.
                  </span>
                  {(s.action ?? "docker-ready") === "docker-ready" && (
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={!!s.options?.apparmor}
                        onChange={(e) => setStep(i, { options: { apparmor: e.target.checked } })}
                      />{" "}
                      Also set AppArmor to unconfined (needed by some Docker images in unprivileged containers)
                    </label>
                  )}
                </div>
              )}
              {s.type === "restart" && (
                <span className="field-help">Shuts the guest down, starts it, and waits until it answers commands again.</span>
              )}
            </li>
          ))}
        </ol>
        <div>
          <button onClick={() => setSteps((xs) => [...xs, { ...NEW_STEP, name: `Step ${xs.length + 1}` }])}>
            <Plus /> Add step
          </button>
        </div>

        <div className="section-label">Variables</div>
        <div className="field-help mt-0">
          Asked for when the recipe runs, and set as environment variables in every shell step. Secrets are typed in or picked from the
          vault at run time, never saved with the recipe, and hidden in the output.
        </div>
        {vars.map((v, i) => (
          <div key={i} className="var-row">
            <input
              aria-label="Variable name"
              className="mono"
              value={v.name}
              placeholder="NAME"
              onChange={(e) => setVar(i, { name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })}
            />
            <input aria-label="Label" value={v.label} placeholder="Label" onChange={(e) => setVar(i, { label: e.target.value })} />
            <input
              aria-label="Default"
              value={v.default}
              placeholder={v.secret ? "No default for secrets" : "Default"}
              disabled={v.secret}
              onChange={(e) => setVar(i, { default: e.target.value })}
            />
            <label className="check">
              <input type="checkbox" checked={v.secret} onChange={(e) => setVar(i, { secret: e.target.checked, default: "" })} /> Secret
            </label>
            <label className="check">
              <input type="checkbox" checked={v.required} onChange={(e) => setVar(i, { required: e.target.checked })} /> Required
            </label>
            <button className="ghost icon" aria-label="Remove variable" onClick={() => setVars((xs) => xs.filter((_, j) => j !== i))}>
              <X />
            </button>
            <input
              aria-label="Help text"
              className="var-help"
              value={v.help}
              placeholder="Help text (optional)"
              onChange={(e) => setVar(i, { help: e.target.value })}
            />
          </div>
        ))}
        <div>
          <button onClick={() => setVars((xs) => [...xs, { name: "", label: "", default: "", secret: false, required: true, help: "" }])}>
            <Plus /> Add variable
          </button>
        </div>

        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {recipe && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name.trim()} onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// --- on a guest -------------------------------------------------------------------------------

/** "Recipes" panel for a guest page: run one, and the guest's recent runs. Admins only. */
export function GuestRecipes({ target, autoOpen }: { target: RunTarget; autoOpen?: boolean }) {
  const [runs, setRuns] = useState<RecipeRun[] | null>(null);
  const [picking, setPicking] = useState(!!autoOpen);
  const [viewing, setViewing] = useState<{ batch?: string; runId?: number } | null>(null);
  const load = useMemo(
    () => () =>
      api
        .get<RecipeRun[]>(`/recipe-runs?connection_id=${target.connection_id}&vmid=${target.vmid}&limit=8`)
        .then(setRuns)
        .catch(() => setRuns([])),
    [target.connection_id, target.vmid],
  );
  useEffect(() => {
    load();
  }, [load]);
  const busy = runs?.some((r) => r.status === "running" || r.status === "queued");
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(load, 3000);
    return () => window.clearInterval(t);
  }, [busy, load]);

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Recipes</h3>
        <div className="grow" />
        <button onClick={() => setPicking(true)}>
          <Play /> Run a recipe
        </button>
      </div>
      {runs === null ? (
        <div className="faint fs-md">Loading…</div>
      ) : runs.length ? (
        <RunHistory runs={runs} showGuest={false} onOpen={(r) => setViewing({ runId: r.id })} />
      ) : (
        <div className="faint fs-md">
          Run a recipe to update this guest, install Docker and more in one go. Manage recipes in{" "}
          <Link to="/settings/automations">Settings › Automations</Link>.
        </div>
      )}
      {picking && (
        <RunRecipeDialog
          targets={[target]}
          onClose={() => setPicking(false)}
          onStarted={(batch) => {
            setPicking(false);
            setViewing({ batch });
            load();
          }}
        />
      )}
      {viewing && (
        <RunViewer
          batch={viewing.batch}
          runId={viewing.runId}
          onClose={() => {
            setViewing(null);
            load();
          }}
        />
      )}
    </div>
  );
}
