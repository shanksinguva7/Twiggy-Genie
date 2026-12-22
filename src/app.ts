import express, { type Express } from "express";
import { apiRouter, type ApiDeps } from "./api/routes";
import { errorHandler, notFoundHandler } from "./http/errors";

export type AppDeps = ApiDeps & {
  // Resolves true when the database answers. May reject or hang; the app guards both.
  checkDb: () => Promise<boolean>;
  dbCheckTimeoutMs?: number;
  // Reverse-proxy hops trusted for req.ip (TRUST_PROXY). 0 ignores X-Forwarded-For.
  trustProxy?: number;
};

export function createApp({ checkDb, dbCheckTimeoutMs = 2000, trustProxy = 0, ...apiDeps }: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy > 0 ? trustProxy : false);
  app.use(express.json({ limit: "100kb" }));

  // Liveness for the deploy health check: never touches the database, so a slow or
  // down database can't fail the deploy or restart the process.
  app.get("/health", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  // Database reachability. Always 200 while the process is up; `db` carries the result.
  app.get("/health/db", async (_req, res) => {
    const db = await withTimeout(checkDb(), dbCheckTimeoutMs).then(
      (ok) => ok === true,
      () => false,
    );
    res.status(200).json({ ok: true, db });
  });

  app.use("/api", apiRouter(apiDeps));
  app.use(notFoundHandler);
  app.use(errorHandler);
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
