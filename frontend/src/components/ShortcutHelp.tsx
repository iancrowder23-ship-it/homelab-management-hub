import { SHORTCUTS } from "../lib/shortcuts";
import { Dialog, Kbd } from "../ui";

/** The `?` sheet: every keyboard shortcut, in this platform's spelling. */
export default function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose}>
      <table className="list shortcuts">
        <thead>
          <tr>
            <th>Keys</th>
            <th>Does</th>
            <th className="desktop-only">Where</th>
          </tr>
        </thead>
        <tbody>
          {SHORTCUTS.map((s) => (
            <tr key={s.combo}>
              <td className="nowrap">
                <Kbd combo={s.combo} />
              </td>
              <td>{s.label}</td>
              <td className="faint desktop-only">{s.scope}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="faint fs-sm mt-12">
        Two-key shortcuts such as G then S are pressed one after the other. Shortcuts without a modifier are ignored while you type in a
        field.
      </p>
    </Dialog>
  );
}
