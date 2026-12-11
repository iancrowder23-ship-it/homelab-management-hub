import { useState } from "react";
import { Download, FileUp, Upload } from "lucide-react";
import { api, type HomepagePlan, type HomepageWidgetPlan } from "../../lib/api";
import { useServices } from "../../lib/services";
import { ServiceIcon, errMsg } from "../../components/common";

type FileKey = "services_yaml" | "widgets_yaml" | "bookmarks_yaml";
const FILES: { key: FileKey; name: string; help: string }[] = [
  { key: "services_yaml", name: "services.yaml", help: "Groups, services, their widgets and site monitors" },
  { key: "widgets_yaml", name: "widgets.yaml", help: "Header widgets: date and time, search, greeting, Glances" },
  { key: "bookmarks_yaml", name: "bookmarks.yaml", help: "Bookmarks, by category" },
];

const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function WidgetPill({ w }: { w: HomepageWidgetPlan }) {
  if (!w.hub_type)
    return (
      <span className="pill bad" title={w.note ?? undefined}>
        {w.homepage_type}: no match
      </span>
    );
  const title = [w.note, w.needs.length ? `fill in after import: ${w.needs.join(", ")}` : null].filter(Boolean).join(" · ");
  return (
    <span className={`pill ${w.skip ? "" : "new"}`} title={title || undefined}>
      {w.homepage_type === w.hub_type ? w.hub_type : `${w.homepage_type} → ${w.hub_type}`}
      {w.needs.length > 0 && " · needs key"}
      {w.skip && " · skipped"}
    </span>
  );
}

function PlanView({ plan }: { plan: HomepagePlan }) {
  const s = plan.summary;
  const sm = plan.created ?? s;
  const done = !!plan.created;
  const verb = done ? "Created" : "Will create";
  return (
    <div className="stack">
      <div className="import-summary">
        <strong className="mr-6">{verb}:</strong>
        <span className="pill new">{n(sm.groups, "group")}</span>
        <span className="pill new">{n(sm.services, "service")}</span>
        <span className="pill new">{n(sm.widgets, "widget")}</span>
        <span className="pill new">{n(sm.monitors, "monitor")}</span>
        <span className="pill new">{n(sm.bookmarks, "bookmark")}</span>
        {s.services_skipped > 0 && <span className="pill">{n(s.services_skipped, "service")} already here</span>}
        {s.bookmarks_skipped > 0 && <span className="pill">{n(s.bookmarks_skipped, "bookmark")} already here</span>}
        {s.unmatched > 0 && <span className="pill bad">{n(s.unmatched, "widget")} without a match</span>}
      </div>
      {plan.warnings.length > 0 && (
        <ul className="subtle plain-list">
          {plan.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {plan.services.length > 0 && (
        <table className="list">
          <thead>
            <tr>
              <th>Service</th>
              <th>Group</th>
              <th>Widgets</th>
              <th>Monitors</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {plan.services.map((sv, i) => (
              <tr key={i} style={sv.exists ? { opacity: 0.55 } : undefined}>
                <td>
                  <div className="row">
                    <ServiceIcon icon={sv.icon} name={sv.name} />
                    <div className="min-w-0">
                      <div>{sv.name}</div>
                      {sv.url && <div className="faint fs-sm">{sv.url}</div>}
                    </div>
                  </div>
                </td>
                <td>{sv.group}</td>
                <td>
                  <div className="row wrap gap-4">
                    {sv.widgets.map((w, j) => (
                      <WidgetPill key={j} w={w} />
                    ))}
                  </div>
                </td>
                <td className="subtle">{sv.monitors.map((m) => m.type).join(", ")}</td>
                <td className="faint fs-sm">{sv.exists ? "Already here, skipped" : sv.notes.join(" · ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {plan.header_widgets.length > 0 && (
        <div className="row wrap gap-4">
          <span className="subtle mr-4">Header widgets:</span>
          {plan.header_widgets.map((w, i) => (
            <WidgetPill key={i} w={w} />
          ))}
        </div>
      )}
      {plan.bookmarks.length > 0 && (
        <div className="subtle">
          Bookmarks: {plan.bookmarks.filter((b) => !b.exists).length} new in{" "}
          {[...new Set(plan.bookmarks.map((b) => b.category))].join(", ")}
        </div>
      )}
      {plan.unmatched.length > 0 && (
        <div className="subtle">
          <strong>Not imported:</strong> {plan.unmatched.map((u) => `${u.homepage_type} (${u.where})`).join(", ")}. These are listed so
          nothing is lost silently; a Custom API widget can usually stand in.
        </div>
      )}
    </div>
  );
}

/** Settings → Import & export: bring a Homepage setup over, or take the hub's layout out. */
export default function ImportExportSettings() {
  const { reload } = useServices();
  const [files, setFiles] = useState<Record<FileKey, string>>({ services_yaml: "", widgets_yaml: "", bookmarks_yaml: "" });
  const [plan, setPlan] = useState<HomepagePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  const body = () => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.trim() ? v : null]));
  const any = Object.values(files).some((v) => v.trim());

  const setFile = (k: FileKey, v: string) => {
    setFiles((f) => ({ ...f, [k]: v }));
    setPlan(null);
  };
  const pick = async (k: FileKey, f: File | undefined) => {
    if (f) setFile(k, await f.text());
  };

  const run = async (apply: boolean) => {
    setError(null);
    setBusy(true);
    try {
      const res = await api.post<HomepagePlan>(apply ? "/import/homepage" : "/import/homepage/preview", body());
      setPlan(res);
      if (apply) await reload();
    } catch (e) {
      setError(errMsg(e));
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };

  const nothingNew =
    plan &&
    !plan.created &&
    Object.entries(plan.summary)
      .filter(([k]) => ["groups", "services", "widgets", "monitors", "bookmarks"].includes(k))
      .every(([, v]) => v === 0);

  const exportFile = async (file: "services" | "widgets" | "bookmarks") => {
    setExportMsg(null);
    try {
      await api.download("/export/homepage", { file });
    } catch (e) {
      setExportMsg(errMsg(e));
    }
  };

  return (
    <div className="stack">
      <div className="glass panel">
        <h3 className="mb-6">Import from Homepage</h3>
        <p className="subtle mt-0">
          Paste or upload Homepage's config files (any of them). You'll see a preview first. Nothing is overwritten: groups with the same
          name are reused, and services or bookmarks that already exist are skipped, so importing twice is safe. API keys written as{" "}
          <code>{"{{HOMEPAGE_VAR_…}}"}</code> can't be read here; those widgets are created and marked so you can fill the key in.
        </p>
        <div className="import-files">
          {FILES.map((f) => (
            <div key={f.key} className="field stack gap-4">
              <div className="row">
                <label className="grow fs-md medium subtle" htmlFor={`import-${f.key}`}>
                  {f.name}
                </label>
                <label className="btn sm">
                  <FileUp size={14} /> Upload
                  <input
                    className="hidden"
                    type="file"
                    accept=".yaml,.yml,text/yaml"
                    onChange={(e) => {
                      pick(f.key, e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                </label>
              </div>
              <textarea
                id={`import-${f.key}`}
                wrap="off"
                value={files[f.key]}
                onChange={(e) => setFile(f.key, e.target.value)}
                spellCheck={false}
                placeholder={`Paste ${f.name}`}
              />
              <span className="field-help">{f.help}</span>
            </div>
          ))}
        </div>
        {error && <div className="error-text mt-10">{error}</div>}
        <div className="row end mt-12">
          {plan?.created && <span className="subtle">Imported. The new services are on the Services page.</span>}
          <div className="grow" />
          <button disabled={!any || busy} onClick={() => run(false)}>
            Preview
          </button>
          <button className="primary" disabled={!plan || !!plan.created || !!nothingNew || busy} onClick={() => run(true)}>
            <Upload /> Import
          </button>
        </div>
        {plan && (
          <div className="mt-14">
            <PlanView plan={plan} />
          </div>
        )}
      </div>

      <div className="glass panel">
        <h3 className="mb-6">Export</h3>
        <p className="subtle mt-0">
          Download the hub's layout in Homepage's format. Secrets are never included: each API key or password becomes a{" "}
          <code>{"{{HOMEPAGE_VAR_…}}"}</code> placeholder. Hub-only widgets (PromQL, Grafana panels, Markdown…) are left out. For a full
          copy with secrets, use a backup instead.
        </p>
        <div className="row">
          <button onClick={() => exportFile("services")}>
            <Download /> services.yaml
          </button>
          <button onClick={() => exportFile("widgets")}>
            <Download /> widgets.yaml
          </button>
          <button onClick={() => exportFile("bookmarks")}>
            <Download /> bookmarks.yaml
          </button>
        </div>
        {exportMsg && <div className="error-text mt-8">{exportMsg}</div>}
      </div>
    </div>
  );
}
