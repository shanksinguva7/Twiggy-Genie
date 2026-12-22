import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../src/app";

let server: Server | undefined;

async function get(path: string, deps: AppDeps) {
  server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server!.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: (await res.json()) as unknown };
}

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("GET /health", () => {
  it("answers {ok:true} without calling the database check", async () => {
    let calls = 0;
    // Would hang for the full timeout if /health ever awaited it.
    const checkDb = () => {
      calls++;
      return new Promise<boolean>(() => {});
    };
    expect(await get("/health", { checkDb, dbCheckTimeoutMs: 60_000 })).toEqual({ status: 200, body: { ok: true } });
    expect(calls).toBe(0);
  });
});

describe("GET /health/db", () => {
  it("reports db: true when the database check succeeds", async () => {
    expect(await get("/health/db", { checkDb: async () => true })).toEqual({ status: 200, body: { ok: true, db: true } });
  });

  it("reports db: false when the database check returns false", async () => {
    expect(await get("/health/db", { checkDb: async () => false })).toEqual({ status: 200, body: { ok: true, db: false } });
  });

  it("still answers 200 with db: false when the database check throws", async () => {
    const checkDb = async (): Promise<boolean> => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:5433");
    };
    expect(await get("/health/db", { checkDb })).toEqual({ status: 200, body: { ok: true, db: false } });
  });

  it("still answers 200 with db: false when the database check hangs", async () => {
    const checkDb = () => new Promise<boolean>(() => {});
    expect(await get("/health/db", { checkDb, dbCheckTimeoutMs: 50 })).toEqual({ status: 200, body: { ok: true, db: false } });
  });
});
