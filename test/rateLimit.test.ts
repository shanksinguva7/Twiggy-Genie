import express from "express";
import { describe, expect, it } from "vitest";
import { errorHandler } from "../src/http/errors";
import { clientKey, rateLimit } from "../src/http/rateLimit";
import { startServer } from "./helpers/http";

function appWithLimit(limit: number, windowMs: number, now: () => number) {
  const app = express();
  app.get("/x", rateLimit({ limit, windowMs, now }), (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return app;
}

describe("rateLimit", () => {
  it("allows `limit` requests per window, then 429 with Retry-After and the error shape", async () => {
    let t = 60_000 * 100 + 15_000; // 15s into a window
    const s = await startServer(appWithLimit(2, 60_000, () => t));
    try {
      expect((await s.fetch("/x")).status).toBe(200);
      expect((await s.fetch("/x")).status).toBe(200);
      const blocked = await s.fetch("/x");
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBe("45");
      expect(await blocked.json()).toEqual({ error: { code: "rate_limited", message: "Too many requests; retry in 45s" } });

      t += 45_000; // next window
      expect((await s.fetch("/x")).status).toBe(200);
    } finally {
      await s.close();
    }
  });
});

describe("clientKey", () => {
  it("drops a port from ip:port forms and leaves plain addresses alone", () => {
    expect(clientKey("203.0.113.5:54321")).toBe("203.0.113.5");
    expect(clientKey("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(clientKey("203.0.113.5")).toBe("203.0.113.5");
    expect(clientKey("2001:db8::1")).toBe("2001:db8::1");
    expect(clientKey("::ffff:127.0.0.1")).toBe("::ffff:127.0.0.1");
    expect(clientKey(undefined)).toBe("unknown");
  });
});
