import { describe, expect, it } from "vitest";
import { remoteDbRefusal } from "./helpers/dbGuard";

describe("remoteDbRefusal", () => {
  it("allows local hosts and an unset URL", () => {
    expect(remoteDbRefusal(undefined, undefined)).toBeNull();
    expect(remoteDbRefusal("postgres://u:p@localhost:5433/db", undefined)).toBeNull();
    expect(remoteDbRefusal("postgres://u:p@127.0.0.1:5433/db", undefined)).toBeNull();
    expect(remoteDbRefusal("postgres://u:p@[::1]:5433/db", undefined)).toBeNull();
    expect(remoteDbRefusal("postgresql://u:p@LOCALHOST/db?sslmode=disable", undefined)).toBeNull();
  });

  it("refuses remote hosts, without echoing the URL", () => {
    const url = "postgresql://user:hunter2@ep-cool-name-123456.ap-southeast-1.aws.neon.tech/db?sslmode=verify-full";
    const refusal = remoteDbRefusal(url, undefined);
    expect(refusal).toMatch(/non-local host/);
    expect(refusal).not.toContain("neon");
    expect(refusal).not.toContain("hunter2");
    expect(remoteDbRefusal("postgres://u:p@10.0.0.5/db", undefined)).not.toBeNull();
    expect(remoteDbRefusal("postgres://u:p@localhost.evil.example/db", undefined)).not.toBeNull();
  });

  it("refuses a local authority whose ?host= points elsewhere, and an empty host", () => {
    expect(remoteDbRefusal("postgres://u:p@localhost/db?host=db.example.com", undefined)).not.toBeNull();
    expect(remoteDbRefusal("postgres:///db", undefined)).not.toBeNull();
    expect(remoteDbRefusal("not a url", undefined)).toMatch(/not a parseable URL/);
  });

  it("ALLOW_REMOTE_DB_TESTS=1 lifts the refusal; other values don't", () => {
    expect(remoteDbRefusal("postgres://u:p@db.example.com/db", "1")).toBeNull();
    expect(remoteDbRefusal("postgres://u:p@db.example.com/db", "true")).not.toBeNull();
  });
});
