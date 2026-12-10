import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import { ThemeProvider, Wallpaper } from "./theme";
import Shell from "./components/Shell";
import AuthScreen from "./pages/AuthScreen";
import Dashboard from "./pages/Dashboard";
import ServicePage from "./pages/ServicePage";
import ProxmoxPage from "./pages/ProxmoxPage";
import ConsolePage from "./pages/ConsolePage";
import MonitorsPage from "./pages/MonitorsPage";
import SettingsPage from "./pages/SettingsPage";

export default function App() {
  const { status, user } = useAuth();

  if (!status) return <ThemeProvider enabled={false}><Wallpaper /></ThemeProvider>;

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
      <Shell>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/s/:slug" element={<ServicePage />} />
          <Route path="/proxmox" element={<ProxmoxPage />} />
          <Route path="/console/:conn/:node/:kind/:vmid" element={<ConsolePage />} />
          <Route path="/monitors" element={<MonitorsPage />} />
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </ThemeProvider>
  );
}
