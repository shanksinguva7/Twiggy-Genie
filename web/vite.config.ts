import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// The chat UI. Built into dist/public, which the Express app serves at /, so the web app,
// /api and /mcp share one origin. In dev (npm run dev:web) /api is proxied to the API.
const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  build: { outDir: fileURLToPath(new URL("../dist/public", import.meta.url)), emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://localhost:3000" } },
});
