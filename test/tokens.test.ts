import { describe, expect, it } from "vitest";
import { bearerToken, generateToken, hashToken, isWellFormedToken } from "../src/auth/tokens";
import { HttpError } from "../src/http/errors";

const req = (authorization?: string) => ({
  get: (name: string) => (name.toLowerCase() === "authorization" ? authorization : undefined),
}) as Parameters<typeof bearerToken>[0];

const catchErr = (fn: () => unknown): HttpError => {
  try {
    fn();
  } catch (e) {
    return e as HttpError;
  }
  throw new Error("expected a throw");
};

describe("token format and hashing", () => {
  it('is "twg_" + 43 base64url characters (32 bytes), unique per call', () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^twg_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.slice(4), "base64url")).toHaveLength(32);
    expect(a).not.toBe(b);
    expect(isWellFormedToken(a)).toBe(true);
  });

  it("hashes with SHA-256 hex", () => {
    expect(hashToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(hashToken(generateToken())).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("bearerToken", () => {
  it("returns the token from a Bearer header (scheme is case-insensitive)", () => {
    const t = generateToken();
    expect(bearerToken(req(`Bearer ${t}`))).toBe(t);
    expect(bearerToken(req(`bearer ${t}`))).toBe(t);
  });

  it("401 unauthorized with WWW-Authenticate: Bearer when the header is missing", () => {
    const e = catchErr(() => bearerToken(req()));
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ status: 401, code: "unauthorized" });
    expect(e.headers["WWW-Authenticate"]).toMatch(/^Bearer /);
  });

  it.each([
    ["Basic dXNlcjpwYXNz"],
    ["Bearer"],
    ["Bearer twg_short"],
    [`Bearer ${"x".repeat(47)}`],
    [`Bearer ${generateToken()} extra`],
    [`Token ${generateToken()}`],
  ])("401 invalid_token for %j", (header) => {
    const e = catchErr(() => bearerToken(req(header)));
    expect(e).toMatchObject({ status: 401, code: "invalid_token" });
    expect(e.headers["WWW-Authenticate"]).toBe('Bearer realm="twiggy", error="invalid_token"');
  });
});
