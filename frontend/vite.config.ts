import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` proxies the API to a backend on :8000 (e.g. `uvicorn app.main:app`).
export default defineConfig({
  plugins: [react()],
  // noVNC uses top-level await (ES2022: Safari 15+, current Chrome/Firefox/Edge).
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
  server: {
    proxy: {
      "/api": { target: "http://127.0.0.1:8000", ws: true, changeOrigin: false },
    },
  },
});
