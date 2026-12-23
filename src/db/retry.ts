// Retry for transient Postgres connection failures, e.g. a serverless database (Neon)
// waking from scale-to-zero, or a pooled connection the server already closed.
//
// Only retry what is safe to run twice:
// - reads (withReadRetry), which may already have reached the server;
// - acquiring a connection (see createPool), where no statement has been sent.
// Never wrap an INSERT/UPDATE, or anything inside a transaction that has started.

const TRANSIENT_NODE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE"]);
// admin_shutdown, crash_shutdown, cannot_connect_now (server starting up); class 08 below.
const TRANSIENT_SQLSTATES = new Set(["57P01", "57P02", "57P03"]);
// node-postgres and pg-pool raise these without a code.
const TRANSIENT_MESSAGES: ReadonlyArray<[prefix: string, label: string]> = [
  ["Connection terminated unexpectedly", "connection_terminated"],
  ["Connection terminated due to connection timeout", "connect_timeout"],
  ["timeout exceeded when trying to connect", "pool_connect_timeout"],
  ["Client has encountered a connection error and is not queryable", "client_broken"],
];

// The error and its cause chain (drizzle wraps driver errors in DrizzleQueryError).
function* chain(err: unknown): Generator<{ code?: unknown; message?: unknown }> {
  for (let e = err, depth = 0; typeof e === "object" && e !== null && depth < 5; depth++) {
    yield e as { code?: unknown; message?: unknown };
    e = (e as { cause?: unknown }).cause;
  }
}

export function isTransientDbError(err: unknown): boolean {
  for (const e of chain(err)) {
    if (typeof e.code === "string" && (TRANSIENT_NODE_CODES.has(e.code) || TRANSIENT_SQLSTATES.has(e.code) || /^08[0-9A-Z]{3}$/.test(e.code))) {
      return true;
    }
    if (typeof e.message === "string" && TRANSIENT_MESSAGES.some(([prefix]) => (e.message as string).startsWith(prefix))) return true;
  }
  return false;
}

// A short, safe label for logs: the SQLSTATE or Node error code, or a fixed label for the
// known code-less messages. Never the message itself, which could carry query text.
export function dbErrorCode(err: unknown): string {
  for (const e of chain(err)) {
    if (typeof e.code === "string" && /^[A-Z0-9_]{1,32}$/.test(e.code)) return e.code;
    if (typeof e.message === "string") {
      const known = TRANSIENT_MESSAGES.find(([prefix]) => (e.message as string).startsWith(prefix));
      if (known) return known[1];
    }
  }
  return "unknown";
}

export type RetryOptions = {
  retries?: number; // extra attempts after the first (default 2)
  backoffMs?: number; // wait before retry n is backoffMs * n (default 300)
  deadlineMs?: number; // don't start a retry once this much time has passed since the first attempt
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function retryTransient<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { retries = 2, backoffMs = 300, deadlineMs, sleep = realSleep, now = Date.now } = opts;
  const start = now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const wait = backoffMs * attempt;
      const pastDeadline = deadlineMs !== undefined && now() - start + wait >= deadlineMs;
      if (attempt > retries || pastDeadline || !isTransientDbError(err)) throw err;
      console.warn(`postgres transient error (${dbErrorCode(err)}); retry ${attempt}/${retries} in ${wait}ms`);
      await sleep(wait);
    }
  }
}

// Reads only: the whole function is re-run, and it may already have reached the server.
export const withReadRetry = retryTransient;
