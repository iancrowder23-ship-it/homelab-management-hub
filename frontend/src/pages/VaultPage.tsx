import { Link } from "react-router-dom";
import { KeyRound } from "lucide-react";
import { canEdit, servicePath } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { Empty } from "../components/common";

/**
 * Placeholder until the full vault page (every credential across services, shared items)
 * is built. For now it points at each service's Vault tab.
 */
export default function VaultPage() {
  const { user } = useAuth();
  const { data } = useServices();
  if (!canEdit(user)) {
    return <div className="glass panel"><Empty icon={<KeyRound />}>The vault is only available to editors and admins.</Empty></div>;
  }
  const services = [...(data?.services ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div>
      <div className="page-head"><h1>Vault</h1></div>
      <div className="glass panel">
        <Empty icon={<KeyRound />}>
          A page listing every credential in one place is coming in a later update.
          For now, each service keeps its passwords, TOTP seeds and notes on its own Vault tab.
        </Empty>
        {services.length > 0 && (
          <div className="row" style={{ flexWrap: "wrap", justifyContent: "center", gap: 6 }}>
            {services.map((s) => <Link key={s.id} className="pill" to={servicePath(s.slug, "vault")}>{s.name}</Link>)}
          </div>
        )}
      </div>
    </div>
  );
}
