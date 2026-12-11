import { useState } from "react";
import { api, type Group, type Service } from "../../lib/api";
import { useAuth } from "../../auth";
import ServiceForm from "../ServiceForm";
import { ConfirmDialog, useToast } from "../../ui";

/** The edit form, moved out of the modal, with the danger zone at the bottom. */
export default function SettingsTab({
  service,
  groups,
  onSaved,
  onDeleted,
}: {
  service: Service;
  groups: Group[];
  onSaved: (s: Service) => void;
  onDeleted: () => void;
}) {
  const { prefs, savePrefs } = useAuth();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const toast = useToast();

  const remove = async () => {
    await api.del(`/services/${service.id}`);
    if ((prefs.pinned ?? []).includes(service.id))
      await savePrefs({ pinned: (prefs.pinned ?? []).filter((id) => id !== service.id) }).catch(() => {});
    onDeleted();
  };

  return (
    <div>
      <div className="glass panel">
        <div className="panel-head">
          <h3>Settings</h3>
        </div>
        {/* key: reset the form when the service is reloaded after saving */}
        <ServiceForm
          key={service.updated_at}
          service={service}
          groups={groups}
          onSaved={(s) => {
            toast.success("Saved");
            onSaved(s);
          }}
        />
      </div>
      <div className="glass panel danger-zone">
        <div className="panel-head">
          <h3>Danger zone</h3>
        </div>
        <div className="row">
          <div className="subtle grow">Delete this service with its docs, vault items, widgets and monitors.</div>
          <button className="danger" onClick={() => setConfirmDelete(true)}>
            Delete service
          </button>
        </div>
      </div>
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${service.name}?`}
          confirmLabel="Delete service"
          onClose={() => setConfirmDelete(false)}
          onConfirm={remove}
        >
          Its docs, vault items, widgets and monitors are deleted too. This can't be undone.
        </ConfirmDialog>
      )}
    </div>
  );
}
