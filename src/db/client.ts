import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { dbErrorCode, retryTransient, withReadRetry } from "./retry";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;

// Tuned for a small app server (B1) in front of a serverless Postgres (Neon free tier),
// which closes connections when it scales to zero after ~5 idle minutes.
export const POOL_SETTINGS = {
  max: 5,
  // Close idle connections ourselves, well before the server drops them.
  idleTimeoutMillis: 30_000,
  // A suspended compute takes a few seconds to wake on the first connect.
  connectionTimeoutMillis: 10_000,
  // TCP keepalive, so a silently dead connection is noticed instead of hanging.
  keepAlive: true,
} as const satisfies PoolConfig;

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, done: (release?: any) => void) => void;

// Retries a transient failure while acquiring a connection: nothing has been sent yet,
// so it is safe for any caller, writes and transactions included (drizzle's
// db.transaction acquires its client this way). The callback form, which pool.query uses
// internally, is left as is; reads get their retry from withReadRetry instead.
class RetryingPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (callback) return super.connect(callback);
    return retryTransient(() => super.connect());
  }
}

// Logs the error code only: never the message, connection string or password. Without a
// listener, an error on an idle client (server restart, scale-to-zero) crashes the process.
export function onPoolError(err: unknown): void {
  console.error(`postgres pool error on an idle client (${dbErrorCode(err)}); the client was discarded`);
}

export function createPool(databaseUrl: string, overrides: Partial<PoolConfig> = {}): Pool {
  const pool = new RetryingPool({ ...POOL_SETTINGS, ...overrides, connectionString: databaseUrl });
  pool.on("error", onPoolError);
  return pool;
}

export const createDb = (pool: Pool): Db => drizzle(pool, { schema });

// For /health/db. Retries transient failures but starts no retry after deadlineMs, so
// the check stays bounded (the app adds a hard cap on top).
export async function pingDb(pool: Pool, deadlineMs = 10_000): Promise<boolean> {
  try {
    await withReadRetry(() => pool.query("select 1"), { deadlineMs });
    return true;
  } catch {
    return false;
  }
}
