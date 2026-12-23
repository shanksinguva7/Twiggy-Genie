import type { Clock } from "../auth/tokens";
import type { Db } from "../db/client";

// What every service call needs. HTTP routes and (later) MCP tools build one per app;
// tests pass a fake clock.
export type ServiceContext = {
  db: Db;
  clock: Clock;
  // Order lifecycle speed-up: simulated minutes per real minute (SIM_SPEED).
  simSpeed: number;
};

// A drizzle transaction, for helpers that must run inside one.
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Executor = Db | Tx;
