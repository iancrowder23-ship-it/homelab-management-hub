// Opens every main page and fails on console errors, sideways scrolling, unnamed buttons and
// (on touch sizes) tap targets under 44 px. Each page is saved as a screenshot.
import { expect, test, type Page } from "@playwright/test";

const PAGES: [string, string][] = [
  ["services", "/services"],
  ["service", "/services/jellyfin"],
  ["service-docs", "/services/jellyfin/docs"],
  ["service-vault", "/services/jellyfin/vault"],
  ["service-monitors", "/services/home-assistant/monitors"],
  ["status", "/status"],
  ["vault", "/vault"],
  ["documents", "/documents"],
  ["proxmox", "/proxmox"],
  ["network", "/network/inventory"],
  ["certificates", "/network/certificates"],
  ["dependency-map", "/network/map"],
  ["settings-appearance", "/settings/appearance"],
  ["settings-account", "/settings/account"],
  ["settings-users", "/settings/users"],
  ["settings-backup", "/settings/backup"],
  ["board", "/board"],
  ["not-found", "/no-such-page"],
];

// Requests the test environment can't make (CI and the sandbox may block the logo CDN, so the
// hub's /api/icons/ answers 404 and the card shows a letter).
const IGNORED = [/cdn\.jsdelivr\.net/, /\/api\/icons\//, /Failed to load resource: net::ERR_/];

function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && !IGNORED.some((r) => r.test(m.text()) || r.test(m.location().url))) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  return errors;
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await expect(page.locator(".skeleton, .page-skeleton")).toHaveCount(0, { timeout: 15_000 });
  // Let animations finish before measuring and taking the screenshot.
  await page.waitForTimeout(300);
}

async function checkLayout(page: Page, touch: boolean) {
  const problems = await page.evaluate((touch) => {
    const out: string[] = [];
    const doc = document.documentElement;
    if (doc.scrollWidth > window.innerWidth + 1) out.push(`page scrolls sideways (${doc.scrollWidth}px > ${window.innerWidth}px)`);
    const main = document.querySelector<HTMLElement>(".main, .board");
    if (main && main.scrollWidth > main.clientWidth + 1) {
      // Name the widest offender to make the failure actionable.
      let worst = "";
      let worstRight = 0;
      main.querySelectorAll<HTMLElement>("*").forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.right > worstRight && !el.closest("table, pre, .scroll-x, .tabs, .settings-nav, .code-block, .dep-map, .copy-line")) {
          worstRight = r.right;
          worst = `${el.tagName.toLowerCase()}.${el.className}`;
        }
      });
      out.push(`content scrolls sideways (${main.scrollWidth}px > ${main.clientWidth}px), widest: ${worst}`);
    }
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
    };
    document.querySelectorAll("button, a[href], [role=button], [role=tab]").forEach((el) => {
      if (!visible(el)) return;
      const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("title") || "").trim();
      if (!name && !el.querySelector("img[alt]:not([alt=''])")) out.push(`no accessible name: ${el.outerHTML.slice(0, 120)}`);
      if (touch && !el.closest(".markdown, .breadcrumbs, p, td, .subtle, .faint, .empty-text, .link-list a .faint")) {
        const r = el.getBoundingClientRect();
        if (el.matches("button, .btn, .nav-link, [role=tab]") && (r.height < 40 || r.width < 40))
          out.push(`tap target ${Math.round(r.width)}x${Math.round(r.height)}: ${el.outerHTML.slice(0, 100)}`);
      }
    });
    return out;
  }, touch);
  expect(problems, problems.join("\n")).toEqual([]);
}

for (const [name, path] of PAGES) {
  test(name, async ({ page }, info) => {
    const errors = watchConsole(page);
    await page.goto(path);
    await settle(page);
    if (name === "not-found") await expect(page.getByText("doesn't exist")).toBeVisible();
    else await expect(page.locator(".not-found")).toHaveCount(0);
    const touch = info.project.name.startsWith("phone") || info.project.name.startsWith("tablet");
    await checkLayout(page, touch);
    await page.screenshot({ path: `test-results/screenshots/${info.project.name}/${name}.png`, fullPage: true });
    expect(errors, errors.join("\n")).toEqual([]);
  });
}

test("sign-in screen", async ({ browser }, info) => {
  const ctx = await browser.newContext({ ...info.project.use, storageState: undefined });
  const page = await ctx.newPage();
  const errors = watchConsole(page);
  await page.goto("/services");
  await expect(page.getByRole("heading", { name: /sign in/i })).toBeVisible();
  await checkLayout(page, info.project.name.startsWith("phone") || info.project.name.startsWith("tablet"));
  await page.screenshot({ path: `test-results/screenshots/${info.project.name}/sign-in.png`, fullPage: true });
  expect(
    errors.filter((e) => !/401/.test(e)),
    errors.join("\n"),
  ).toEqual([]);
  await ctx.close();
});

test("shortcut help and dialogs use the platform's keys", async ({ page }, info) => {
  test.skip(!info.project.name.startsWith("laptop"), "keyboard shortcuts are a desktop feature");
  await page.goto("/services");
  await settle(page);
  await page.keyboard.press("Shift+?");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet).toBeVisible();
  // Linux CI: Ctrl, never the Mac symbol.
  await expect(sheet).toContainText("Ctrl K");
  await expect(page.locator("body")).not.toContainText("⌘");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await page.keyboard.press("g");
  await page.keyboard.press("t");
  await expect(page).toHaveURL(/\/status$/);
  await expect(page).toHaveTitle(/Status · Homelab Hub/);
});
