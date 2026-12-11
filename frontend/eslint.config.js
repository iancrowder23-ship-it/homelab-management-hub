// ESLint for the frontend (CI runs `npm run lint`). Formatting is Prettier's job.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import jsxA11y from "eslint-plugin-jsx-a11y";
import prettier from "eslint-config-prettier";
import globals from "globals";

// Phase 6 rules: in-app dialogs and toasts instead of browser popups, and no hard-coded Mac
// shortcut symbols (use <Kbd combo="mod+k" /> or keyLabels(), which pick ⌘ or Ctrl).
const MAC_SYMBOLS = "/[⌘⌥⇧⌃]/";
const noMacSymbols = [
  "error",
  { selector: `Literal[value=${MAC_SYMBOLS}]`, message: "Use <Kbd combo=…> or keyLabels() instead of a hard-coded Mac key symbol." },
  { selector: `JSXText[value=${MAC_SYMBOLS}]`, message: "Use <Kbd combo=…> instead of a hard-coded Mac key symbol." },
  { selector: `TemplateElement[value.raw=${MAC_SYMBOLS}]`, message: "Use keyLabels() instead of a hard-coded Mac key symbol." },
];

export default tseslint.config(
  { ignores: ["dist", "node_modules", "test-results", "playwright-report"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks, "jsx-a11y": jsxA11y },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "no-alert": "error",
      "no-restricted-globals": [
        "error",
        { name: "confirm", message: "Use useConfirm() from src/ui." },
        { name: "alert", message: "Use useToast() from src/ui." },
        { name: "prompt", message: "Use a Dialog with a field." },
      ],
      "no-restricted-syntax": noMacSymbols,
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      // Accessibility: names on controls and images, valid ARIA.
      "jsx-a11y/alt-text": "error",
      "jsx-a11y/anchor-has-content": "error",
      "jsx-a11y/aria-props": "error",
      "jsx-a11y/aria-proptypes": "error",
      "jsx-a11y/aria-role": "error",
      "jsx-a11y/role-has-required-aria-props": "error",
      "jsx-a11y/control-has-associated-label": [
        "error",
        { ignoreElements: ["input", "select", "textarea", "td", "th", "tr", "li", "a", "option"], depth: 4 },
      ],
      "jsx-a11y/no-redundant-roles": "error",
      "jsx-a11y/tabindex-no-positive": "error",
    },
  },
  // The one place the symbols are spelled out.
  { files: ["src/lib/platform.ts"], rules: { "no-restricted-syntax": "off" } },
  {
    files: ["e2e/**/*.ts", "playwright.config.ts"],
    languageOptions: { globals: globals.node },
  },
  prettier,
);
