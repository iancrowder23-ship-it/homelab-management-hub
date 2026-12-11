import { Link, useLocation } from "react-router-dom";
import { Compass } from "lucide-react";
import { usePageTitle } from "../lib/title";
import { EmptyState } from "../ui";

/** Shown for any address the hub doesn't know, instead of silently going home. */
export default function NotFound({ what = "page" }: { what?: string }) {
  const { pathname } = useLocation();
  usePageTitle("Not found");
  return (
    <div className="glass panel not-found">
      <EmptyState
        icon={<Compass />}
        title={`This ${what} doesn't exist`}
        action={
          <div className="row center">
            <Link className="btn primary" to="/services">
              Go to Services
            </Link>
            <button onClick={() => history.back()}>Go back</button>
          </div>
        }
      >
        Nothing lives at <code>{pathname}</code>. It may have been renamed or deleted, or the link is mistyped.
      </EmptyState>
    </div>
  );
}
