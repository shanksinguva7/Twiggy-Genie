import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config";

describe("loadConfig", () => {
  it("accepts a postgres URL and defaults PORT to 3000", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://u:p@localhost:5433/db" })).toEqual({
      DATABASE_URL: "postgres://u:p@localhost:5433/db",
      PORT: 3000,
      TRUST_PROXY: 0,
    });
  });

  it("parses TRUST_PROXY as a hop count and rejects junk", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://localhost/db", TRUST_PROXY: "1" }).TRUST_PROXY).toBe(1);
    expect(loadConfig({ DATABASE_URL: "postgres://localhost/db", TRUST_PROXY: "" }).TRUST_PROXY).toBe(0);
    expect(() => loadConfig({ DATABASE_URL: "postgres://localhost/db", TRUST_PROXY: "true" })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://localhost/db", TRUST_PROXY: "-1" })).toThrow(/TRUST_PROXY/);
  });

  it("fails fast with a message naming DATABASE_URL when it is missing", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL: is required/);
  });

  it("does not echo the invalid value in the error", () => {
    const secret = "mysql://admin:hunter2-secret@db:3306/x";
    let message = "";
    try {
      loadConfig({ DATABASE_URL: secret });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL: must be a postgres/);
    expect(message).not.toContain("hunter2-secret");
  });

  it("treats an empty PORT as unset", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://localhost/db", PORT: "" }).PORT).toBe(3000);
  });

  it("rejects a non-numeric PORT", () => {
    expect(() => loadConfig({ DATABASE_URL: "postgres://localhost/db", PORT: "abc" })).toThrow(/PORT/);
  });
});
