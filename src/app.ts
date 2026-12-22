import express, { type Express } from "express";

export type AppDeps = {
  // Resolves true when the database answers. May reject or hang; the app guards both.
  checkDb: () => Promise<boolean>;
  dbCheckTimeoutMs?: number;
};

export function createApp({ checkDb, dbCheckTimeoutMs = 2000 }: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  // Always 200 while the process is up; `db` reports reachability separately.
  app.get("/health", async (_req, res) => {
    const db = await withTimeout(checkDb(), dbCheckTimeoutMs).then(
      (ok) => ok === true,
      () => false,
    );
    res.status(200).json({ ok: true, db });
  });

  return app;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
