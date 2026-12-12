import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { useAuth } from "./auth";
import { ThemeProvider } from "./theme";
import Wallpaper from "./components/Wallpaper";
import { servicePath } from "./lib/api";
import { ServicesProvider } from "./lib/services";
import Shell from "./components/Shell";
import AuthScreen from "./pages/AuthScreen";
import ServicesPage from "./pages/ServicesPage";
import ServicePage from "./pages/ServicePage";
import ProxmoxPage from "./pages/ProxmoxPage";
import ConsolePage from "./pages/ConsolePage";
import GuestPage from "./pages/GuestPage";
import StatusPage, { IncidentsPage } from "./pages/StatusPage";
import SettingsPage from "./pages/SettingsPage";
import VaultPage from "./pages/VaultPage";
import DocumentsPage from "./pages/DocumentsPage";
import MetricsPage from "./pages/MetricsPage";
import NetworkPage from "./pages/NetworkPage";
import StatusBoard from "./pages/StatusBoard";
import DocLinkPage from "./pages/DocLinkPage";
import { GrafanaProvider } from "./lib/grafana";
import { CloudflareProvider } from "./lib/cloudflare";
import CloudflarePage from "./pages/CloudflarePage";
import NotFound from "./pages/NotFound";
import DisplayPage from "./pages/DisplayPage";
import UpdatesPage from "./pages/UpdatesPage";
import HardwarePage from "./pages/HardwarePage";

/** Old `/s/:slug?tab=docs&doc=3` links (bookmarks, older notifications) → `/services/:slug/docs?doc=3`. */
function LegacyServiceRedirect() {
  const { slug = "" } = useParams();
  const params = new URLSearchParams(useLocation().search);
  const tab = params.get("tab");
  params.delete("tab");
  const rest = params.toString();
  return <Navigate to={`${servicePath(slug, tab)}${rest ? `?${rest}` : ""}`} replace />;
}

/** Keeps the query string and hash when an old path moves. */
function KeepQueryRedirect({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} replace />;
}

export default function App() {
  const { status, user } = useAuth();
  const { pathname } = useLocation();

  // A paired wall display has no account: it never goes through sign-in.
  if (pathname === "/display")
    return (
      <ThemeProvider enabled={false}>
        <Wallpaper />
        <DisplayPage />
      </ThemeProvider>
    );

  if (!status)
    return (
      <ThemeProvider enabled={false}>
        <Wallpaper />
      </ThemeProvider>
    );

  if (!user) {
    return (
      <ThemeProvider enabled={false}>
        <Wallpaper />
        <AuthScreen />
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider enabled>
      <Wallpaper />
      <ServicesProvider>
        <GrafanaProvider>
          <CloudflareProvider>
            <Routes>
              {/* Full screen, without the sidebar. */}
              <Route path="/board" element={<StatusBoard />} />
              <Route
                path="*"
                element={
                  <Shell>
                    <Routes>
                      <Route path="/" element={<KeepQueryRedirect to="/services" />} />
                      <Route path="/services" element={<ServicesPage />} />
                      <Route path="/services/:slug" element={<ServicePage />} />
                      <Route path="/services/:slug/:tab" element={<ServicePage />} />
                      <Route path="/status" element={<StatusPage />} />
                      <Route path="/status/incidents" element={<IncidentsPage />} />
                      <Route path="/vault" element={<VaultPage />} />
                      <Route path="/documents" element={<DocumentsPage />} />
                      <Route path="/proxmox" element={<ProxmoxPage />} />
                      <Route path="/proxmox/:conn/:node/:kind/:vmid" element={<GuestPage />} />
                      <Route path="/metrics" element={<MetricsPage />} />
                      <Route path="/updates" element={<UpdatesPage />} />
                      <Route path="/hardware" element={<HardwarePage />} />
                      <Route path="/console/:conn/:node/:kind/:vmid" element={<ConsolePage />} />
                      <Route path="/settings/*" element={<SettingsPage />} />
                      <Route path="/network/*" element={<NetworkPage />} />
                      <Route path="/cloudflare/*" element={<CloudflarePage />} />
                      <Route path="/go/doc" element={<DocLinkPage />} />
                      {/* Old addresses keep working. */}
                      <Route path="/s/:slug" element={<LegacyServiceRedirect />} />
                      <Route path="/monitors" element={<KeepQueryRedirect to="/status" />} />
                      <Route path="*" element={<NotFound />} />
                    </Routes>
                  </Shell>
                }
              />
            </Routes>
          </CloudflareProvider>
        </GrafanaProvider>
      </ServicesProvider>
    </ThemeProvider>
  );
}
