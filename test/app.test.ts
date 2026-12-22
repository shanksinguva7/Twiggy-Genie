import { afterEach, describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../src/app";
import { startServer, type TestServer } from "./helpers/http";

// No database: the API answers 503 after validation, which is enough to exercise
// routing, the rate limiter, trust proxy and the error shape.

let s: TestServer | undefined;
const start = async (deps: Partial<AppDeps> = {}) => (s = await startServer(createApp({ checkDb: async () => false, ...deps })));
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const postEvalToken = (srv: TestServer, forwardedFor?: string) =>
  srv.fetch("/api/eval/token", {
    method: "POST",
    headers: { "content-type": "application/json", ...(forwardedFor && { "x-forwarded-for": forwardedFor }) },
    body: JSON.stringify({ diet: "veg", city: "Pune" }),
  });

describe("TRUST_PROXY and the eval-token rate limit", () => {
  const evalTokenLimit = { limit: 2, windowMs: 60_000 };

  it("TRUST_PROXY=0 ignores X-Forwarded-For: different forwarded IPs share one bucket", async () => {
    const srv = await start({ trustProxy: 0, evalTokenLimit });
    const statuses = [];
    for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) statuses.push((await postEvalToken(srv, ip)).status);
    expect(statuses).toEqual([503, 503, 429]);
  });

  it("TRUST_PROXY=1 takes the client IP from X-Forwarded-For: separate buckets per client", async () => {
    const srv = await start({ trustProxy: 1, evalTokenLimit });
    const statuses = [];
    for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) statuses.push((await postEvalToken(srv, ip)).status);
    expect(statuses).toEqual([503, 503, 503]);

    // The same forwarded client is still limited.
    const same = [];
    for (let i = 0; i < 3; i++) same.push((await postEvalToken(srv, "198.51.100.7")).status);
    expect(same).toEqual([503, 503, 429]);
  });

  it("TRUST_PROXY=1 uses the last hop, so a client can't spoof a fresh IP by prepending one", async () => {
    const srv = await start({ trustProxy: 1, evalTokenLimit });
    const statuses = [];
    for (const fake of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) statuses.push((await postEvalToken(srv, `${fake}, 198.51.100.9`)).status);
    expect(statuses).toEqual([503, 503, 429]);
  });

  it("TRUST_PROXY=1 treats ip:port forwarded addresses from one client as one bucket", async () => {
    const srv = await start({ trustProxy: 1, evalTokenLimit });
    const statuses = [];
    for (const port of [1111, 2222, 3333]) statuses.push((await postEvalToken(srv, `198.51.100.8:${port}`)).status);
    expect(statuses).toEqual([503, 503, 429]);
  });

  it("only /api/eval/token is rate limited", async () => {
    const srv = await start({ evalTokenLimit: { limit: 1, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) expect((await srv.fetch("/api/me")).status).toBe(503);
  });
});

describe("error shape", () => {
  it("400 with {error:{code,message}} for an invalid profile, before touching the database", async () => {
    const srv = await start();
    const res = await srv.fetch("/api/eval/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diet: "vegan", city: "Pune" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "invalid_request", message: "diet: must be one of: veg, jain, eggetarian, nonveg" },
    });
  });

  it("400 invalid_json for a malformed body", async () => {
    const srv = await start();
    const res = await srv.fetch("/api/eval/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "invalid_json", message: "Request body is not valid JSON" } });
  });

  it("404 not_found for an unknown route", async () => {
    const srv = await start();
    const res = await srv.fetch("/api/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});
