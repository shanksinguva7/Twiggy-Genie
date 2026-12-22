import { createApp } from "./app";
import { loadConfigOrExit } from "./config";
import { createDb, createPool, pingDb } from "./db/client";

const config = loadConfigOrExit();
const pool = createPool(config.DATABASE_URL);
const app = createApp({ checkDb: () => pingDb(pool), db: createDb(pool), trustProxy: config.TRUST_PROXY });

const server = app.listen(config.PORT, () => {
  console.log(`twiggy-genie listening on http://localhost:${config.PORT}`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
