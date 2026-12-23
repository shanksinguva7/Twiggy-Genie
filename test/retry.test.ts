import { afterEach, describe, expect, it, vi } from "vitest";
import { createPool, onPoolError, POOL_SETTINGS } from "../src/db/client";
import { dbErrorCode, isTransientDbError, retryTransient } from "../src/db/retry";

const withCode = (code: string, message = "boom") => Object.assign(new Error(message), { code });
// drizzle wraps driver errors and keeps the original as `cause`.
const wrapped = (cause: unknown) => Object.assign(new Error("Failed query: select 1"), { cause });

afterEach(() => vi.restoreAllMocks());

describe("isTransientDbError", () => {
  it("accepts connection-level failures, including ones wrapped as a cause", () => {
    for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", "57P01", "57P02", "57P03", "08006", "08001", "08P01"]) {
      expect(isTransientDbError(withCode(code)), code).toBe(true);
    }
    expect(isTransientDbError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isTransientDbError(new Error("Connection terminated due to connection timeout"))).toBe(true);
    expect(isTransientDbError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isTransientDbError(wrapped(withCode("57P01")))).toBe(true);
    expect(isTransientDbError(wrapped(new Error("Connection terminated unexpectedly")))).toBe(true);
  });

  it("rejects everything else: constraint, syntax and permission errors, plain errors, non-errors", () => {
    for (const code of ["23505", "42P01", "42501", "40001", "ECONNREFUSED", "ENOTFOUND", "28P01"]) {
      expect(isTransientDbError(withCode(code)), code).toBe(false);
    }
    expect(isTransientDbError(new Error("something else"))).toBe(false);
    expect(isTransientDbError(wrapped(withCode("23505")))).toBe(false);
    expect(isTransientDbError("ECONNRESET")).toBe(false);
    expect(isTransientDbError(undefined)).toBe(false);
  });
});

describe("dbErrorCode", () => {
  it("returns a code or a fixed label, never the message", () => {
    expect(dbErrorCode(withCode("ECONNRESET", "read ECONNRESET at postgres://u:secret@host/db"))).toBe("ECONNRESET");
    expect(dbErrorCode(wrapped(withCode("57P01")))).toBe("57P01");
    expect(dbErrorCode(new Error("Connection terminated unexpectedly"))).toBe("connection_terminated");
    expect(dbErrorCode(new Error("password authentication failed for user secret"))).toBe("unknown");
    expect(dbErrorCode(withCode("not a code; drop table x"))).toBe("unknown");
  });
});

describe("retryTransient", () => {
  const fakeTime = () => {
    let t = 0;
    const sleeps: number[] = [];
    return { sleeps, now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)) };
  };

  it("retries transient failures up to 2 times with 300ms then 600ms backoff", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const time = fakeTime();
    let calls = 0;
    const result = await retryTransient(async () => {
      if (++calls < 3) throw withCode("ECONNRESET");
      return "ok";
    }, time);
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(time.sleeps).toEqual([300, 600]);
  });

  it("gives up after 2 retries and rethrows the last error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const err = withCode("57P01");
    await expect(retryTransient(async () => (calls++, Promise.reject(err)), fakeTime())).rejects.toBe(err);
    expect(calls).toBe(3);
  });

  it("does not retry a non-transient error", async () => {
    let calls = 0;
    await expect(retryTransient(async () => (calls++, Promise.reject(withCode("23505"))), fakeTime())).rejects.toMatchObject({ code: "23505" });
    expect(calls).toBe(1);
  });

  it("starts no retry once the deadline would be passed", async () => {
    const time = fakeTime();
    let calls = 0;
    const slowFail = async () => {
      calls++;
      await time.sleep(9_900); // the attempt itself takes 9.9s
      throw withCode("ETIMEDOUT");
    };
    await expect(retryTransient(slowFail, { ...time, deadlineMs: 10_000 })).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(calls).toBe(1);
  });

  it("logs the error code only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    await retryTransient(async () => {
      if (++calls === 1) throw withCode("ECONNRESET", "reset by postgres://u:hunter2@db/x");
      return 1;
    }, fakeTime());
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toBe("postgres transient error (ECONNRESET); retry 1/2 in 300ms");
  });
});

describe("pool configuration and error handler", () => {
  // No connection is made: pg connects lazily, and these tests never query.
  const url = "postgres://user:hunter2@localhost:1/never";

  it("applies the pool settings", async () => {
    const pool = createPool(url);
    try {
      expect(POOL_SETTINGS).toEqual({ max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, keepAlive: true });
      expect(pool.options).toMatchObject(POOL_SETTINGS);
    } finally {
      await pool.end();
    }
  });

  it("an idle-client error does not throw, and only its code is logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = createPool(url);
    try {
      // Without a listener, EventEmitter would throw this (and crash the process).
      expect(() => pool.emit("error", withCode("57P01", "terminating connection; password hunter2"))).not.toThrow();
      expect(() => pool.emit("error", new Error("Connection terminated unexpectedly"))).not.toThrow();
      expect(() => onPoolError("not even an error")).not.toThrow();
      const lines = logged.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([
        "postgres pool error on an idle client (57P01); the client was discarded",
        "postgres pool error on an idle client (connection_terminated); the client was discarded",
        "postgres pool error on an idle client (unknown); the client was discarded",
      ]);
      expect(lines.join("\n")).not.toMatch(/hunter2|postgres:\/\//);
    } finally {
      await pool.end();
    }
  });
});
