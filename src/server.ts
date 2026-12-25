import { existsSync } from "node:fs";
import path from "node:path";
import { createApp } from "./app";
import { loadConfigOrExit } from "./config";
import { createDb, createPool, pingDb } from "./db/client";
import { createGenieModel } from "./genie/model";

const config = loadConfigOrExit();
const pool = createPool(config.DATABASE_URL);
const model = createGenieModel(config);
// Genie calls this same process's /mcp over loopback unless GENIE_MCP_URL says otherwise.
const mcpUrl = config.GENIE_MCP_URL ?? `http://127.0.0.1:${config.PORT}/mcp`;
// dist/public next to the compiled server; from src/ (npm run dev) the last build's copy.
const webDir = [path.join(__dirname, "public"), path.join(__dirname, "..", "dist", "public")].find((d) => existsSync(path.join(d, "index.html")));
const app = createApp({
  checkDb: () => pingDb(pool),
  db: createDb(pool),
  trustProxy: config.TRUST_PROXY,
  simSpeed: config.SIM_SPEED,
  webDir,
  genie: { model, modelId: model ? `${config.GENIE_PROVIDER}:${config.GENIE_MODEL}` : undefined, mcpUrl: () => mcpUrl },
});

// 0.0.0.0 so the host's proxy can reach the process inside a container.
const server = app.listen(config.PORT, "0.0.0.0", () => {
  console.log(`twiggy-genie listening on 0.0.0.0:${config.PORT}`);
  console.log(webDir ? `web: serving ${webDir}` : "web: no build found (npm run build), / is not served");
  console.log(model ? `genie: ${config.GENIE_PROVIDER} ${config.GENIE_MODEL}` : "genie: no GEMINI_API_KEY set, chat answers 503");
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
