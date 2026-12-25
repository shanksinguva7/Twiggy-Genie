import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config";

describe("loadConfig", () => {
  it("accepts a postgres URL and defaults PORT to 3000", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://u:p@localhost:5433/db" })).toEqual({
      DATABASE_URL: "postgres://u:p@localhost:5433/db",
      PORT: 3000,
      TRUST_PROXY: 0,
      SIM_SPEED: 12,
      GENIE_PROVIDER: "google",
      GENIE_MODEL: "gemini-3.5-flash-lite",
      GENIE_THINKING_LEVEL: "minimal",
    });
  });

  it("reads the Genie provider, model, key and MCP URL, treating empty values as unset", () => {
    const url = "postgres://localhost/db";
    const c = loadConfig({ DATABASE_URL: url, GENIE_MODEL: "gemini-3.8-flash", GENIE_THINKING_LEVEL: "low", GEMINI_API_KEY: "k-123", GENIE_MCP_URL: "http://127.0.0.1:3000/mcp" });
    expect(c).toMatchObject({ GENIE_PROVIDER: "google", GENIE_MODEL: "gemini-3.8-flash", GENIE_THINKING_LEVEL: "low", GEMINI_API_KEY: "k-123", GENIE_MCP_URL: "http://127.0.0.1:3000/mcp" });
    const blank = loadConfig({ DATABASE_URL: url, GENIE_PROVIDER: "", GENIE_MODEL: " ", GEMINI_API_KEY: "", GENIE_MCP_URL: "" });
    expect(blank).toMatchObject({ GENIE_PROVIDER: "google", GENIE_MODEL: "gemini-3.5-flash-lite", GENIE_THINKING_LEVEL: "minimal" });
    expect(blank.GEMINI_API_KEY).toBeUndefined();
    expect(blank.GENIE_MCP_URL).toBeUndefined();
  });

  it("rejects an unknown provider, a malformed model id or MCP URL, without echoing values", () => {
    const url = "postgres://localhost/db";
    expect(() => loadConfig({ DATABASE_URL: url, GENIE_PROVIDER: "openai" })).toThrow(/GENIE_PROVIDER: must be one of: google/);
    expect(() => loadConfig({ DATABASE_URL: url, GENIE_MODEL: "gemini 3 flash" })).toThrow(/GENIE_MODEL/);
    expect(() => loadConfig({ DATABASE_URL: url, GENIE_MCP_URL: "ftp://x" })).toThrow(/GENIE_MCP_URL/);
    expect(() => loadConfig({ DATABASE_URL: url, GENIE_THINKING_LEVEL: "max" })).toThrow(/GENIE_THINKING_LEVEL/);
    expect(loadConfig({ DATABASE_URL: url, GENIE_THINKING_LEVEL: "minimal" }).GENIE_THINKING_LEVEL).toBe("minimal");
    expect(loadConfig({ DATABASE_URL: url, GENIE_THINKING_LEVEL: "" }).GENIE_THINKING_LEVEL).toBe("minimal");
    let message = "";
    try {
      loadConfig({ DATABASE_URL: url, GENIE_MODEL: "bad model sk-secret-123" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("sk-secret-123");
  });

  it("parses SIM_SPEED as a positive number (decimals allowed) and rejects junk", () => {
    const url = "postgres://localhost/db";
    expect(loadConfig({ DATABASE_URL: url, SIM_SPEED: "1" }).SIM_SPEED).toBe(1);
    expect(loadConfig({ DATABASE_URL: url, SIM_SPEED: "0.5" }).SIM_SPEED).toBe(0.5);
    expect(loadConfig({ DATABASE_URL: url, SIM_SPEED: "" }).SIM_SPEED).toBe(12);
    for (const bad of ["0", "-3", "fast", "5000"]) expect(() => loadConfig({ DATABASE_URL: url, SIM_SPEED: bad }), bad).toThrow(/SIM_SPEED/);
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

  it("falls back to WEBSITES_PORT when PORT is unset, and prefers PORT when both are set", () => {
    const url = "postgres://localhost/db";
    expect(loadConfig({ DATABASE_URL: url, WEBSITES_PORT: "8080" }).PORT).toBe(8080);
    expect(loadConfig({ DATABASE_URL: url, PORT: "", WEBSITES_PORT: "8080" }).PORT).toBe(8080);
    expect(loadConfig({ DATABASE_URL: url, PORT: "8181", WEBSITES_PORT: "8080" }).PORT).toBe(8181);
    expect(loadConfig({ DATABASE_URL: url, WEBSITES_PORT: "" }).PORT).toBe(3000);
    expect(() => loadConfig({ DATABASE_URL: url, WEBSITES_PORT: "http" })).toThrow(/WEBSITES_PORT/);
    expect(loadConfig({ DATABASE_URL: url, WEBSITES_PORT: "8080" })).not.toHaveProperty("WEBSITES_PORT");
  });

  it("rejects a non-numeric PORT", () => {
    expect(() => loadConfig({ DATABASE_URL: "postgres://localhost/db", PORT: "abc" })).toThrow(/PORT/);
  });
});
