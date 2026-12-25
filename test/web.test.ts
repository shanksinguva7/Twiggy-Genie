import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { startServer, type TestServer } from "./helpers/http";

// The built chat UI is served on the same origin, without shadowing /api, /mcp or /health.

let dir: string;
let srv: TestServer;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "twiggy-web-"));
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Twiggy Genie</title>");
  writeFileSync(path.join(dir, "assets", "app-abc123.js"), "console.log(1)");
  srv = await startServer(createApp({ checkDb: async () => true, webDir: dir }));
});
afterAll(async () => {
  await srv.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("web UI serving", () => {
  it("serves the app shell at / and at client routes, never cached", async () => {
    for (const p of ["/", "/chat", "/orders/123"]) {
      const res = await srv.fetch(p);
      expect(res.status, p).toBe(200);
      expect(res.headers.get("content-type"), p).toMatch(/text\/html/);
      expect(res.headers.get("cache-control"), p).toBe("no-cache");
      expect(await res.text()).toContain("Twiggy Genie");
    }
  });

  it("serves hashed assets with a long cache, and a missing asset is a 404", async () => {
    const res = await srv.fetch("/assets/app-abc123.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toMatch(/max-age=31536000.*immutable/);
    expect((await srv.fetch("/assets/missing.js")).status).toBe(404);
  });

  it("leaves /api, /mcp and /health to their own handlers", async () => {
    const api = await srv.fetch("/api/nope");
    expect(api.status).toBe(404);
    expect(api.headers.get("content-type")).toMatch(/json/);
    expect((await srv.fetch("/mcp")).status).toBe(405);
    expect(await (await srv.fetch("/health")).json()).toEqual({ ok: true });
  });

  it("without a web build, / is a JSON 404", async () => {
    const bare = await startServer(createApp({ checkDb: async () => true }));
    try {
      const res = await bare.fetch("/");
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toMatch(/json/);
    } finally {
      await bare.close();
    }
  });
});
