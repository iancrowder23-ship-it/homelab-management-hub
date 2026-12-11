// Visual checks (Phase 6): the main pages at phone, tablet, laptop and wide sizes, in light and
// dark. Run against a seeded stack:
//   python scripts/visual_seed.py http://127.0.0.1:8080 frontend/e2e/.auth/state.json
//   cd frontend && HUB_URL=http://127.0.0.1:8080 npx playwright test
// Screenshots land in test-results/screenshots (CI keeps them as an artifact).
import { defineConfig, type Project } from "@playwright/test";

const sizes = {
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  tablet: { viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  laptop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  wide: { viewport: { width: 1728, height: 1080 }, deviceScaleFactor: 1 },
};

const projects: Project[] = [];
for (const [size, use] of Object.entries(sizes)) {
  for (const colorScheme of ["light", "dark"] as const) {
    projects.push({ name: `${size}-${colorScheme}`, use: { ...use, colorScheme } });
  }
}

export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results/output",
  timeout: 60_000,
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: process.env.HUB_URL ?? "http://127.0.0.1:8080",
    storageState: "e2e/.auth/state.json",
    trace: "off",
    // The sandbox and CI may ship their own Chromium.
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : undefined,
  },
  projects,
});
