import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";

export type TestServer = {
  url: string;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  close: () => Promise<void>;
};

// Listens on a random local port so tests use real HTTP without a fixed port.
export async function startServer(app: Express): Promise<TestServer> {
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    fetch: (path, init) => fetch(url + path, init),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
