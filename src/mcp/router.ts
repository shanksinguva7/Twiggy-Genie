import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Router, type Request } from "express";
import { createAuth, systemClock, type Clock } from "../auth/tokens";
import type { Db } from "../db/client";
import { HttpError } from "../http/errors";
import { rateLimit } from "../http/rateLimit";
import { DEFAULT_SIM_SPEED } from "../services/simulator";
import { buildMcpServer } from "./tools";

// POST /mcp: remote MCP over Streamable HTTP, stateless. Each request authenticates the
// bearer token with the same lookup as the REST API, then gets a fresh server and transport
// (no session ids) in JSON response mode, so no proxy has to hold an event stream open.

export type McpDeps = {
  db?: Db;
  clock?: Clock;
  simSpeed?: number;
  // Requests per user per minute (PLAN: per token, never per IP).
  mcpLimit?: { limit: number; windowMs: number };
  // Extra browser origins allowed to call /mcp (absent Origin, same host and localhost are always allowed).
  allowedOrigins?: readonly string[];
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// PLAN: validate Origin (DNS-rebinding protection). Non-browser clients send none.
function originAllowed(req: Request, allowed: readonly string[]): boolean {
  const origin = req.get("origin");
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.host === req.get("host") || LOCAL_HOSTS.has(u.hostname) || allowed.includes(u.origin);
  } catch {
    return false;
  }
}

const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

export function mcpRouter({ db, clock = systemClock, simSpeed = DEFAULT_SIM_SPEED, mcpLimit = { limit: 300, windowMs: 60_000 }, allowedOrigins = [] }: McpDeps): Router {
  const router = Router();
  const auth = db ? createAuth({ db, clock }) : undefined;

  router.post(
    "/",
    async (req, res, next) => {
      if (!originAllowed(req, allowedOrigins)) return next(new HttpError(403, "forbidden_origin", "This Origin may not call /mcp"));
      if (!db || !auth) return next(new HttpError(503, "service_unavailable", "Database is not configured"));
      res.locals.userId = (await auth.authenticate(req)).id;
      next();
    },
    rateLimit({ ...mcpLimit, key: (req) => `mcp:${String(req.res?.locals.userId)}` }),
    async (req, res) => {
      const server = buildMcpServer({ db: db!, clock, simSpeed }, res.locals.userId as string);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    },
  );

  // Stateless: no standalone event stream and no sessions to delete.
  router.all("/", (_req, res) => {
    res.status(405).set("Allow", "POST").json(rpcError(-32000, "Method not allowed: use POST"));
  });

  return router;
}
