// MCP smoke test, host-neutral: npm run mcp:smoke -- <base-url>
// Gets an eval token from POST /api/eval/token, connects to <base>/mcp with the official
// SDK client, lists the tools and walks the full flow (search -> menu -> add -> view ->
// preview -> place -> track -> cancel) plus two guardrail checks. Prints PASS/FAIL per
// step and exits 1 on any failure. Never prints the token. Each run creates one is_eval
// user and one (cancelled) order.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const EXPECTED_TOOLS = ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"];
const PROFILE = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };
const WAIT_SECONDS = Number(process.env.SMOKE_WAIT_SECONDS ?? 300);

type ToolResult = { isError?: boolean; structuredContent?: any };

function parseBase(arg: string | undefined): string {
  if (!arg) throw new Error("usage: npm run mcp:smoke -- <base-url>   e.g. https://<app>.azurewebsites.net");
  const url = new URL(arg);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("base URL must be http(s)");
  return url.origin;
}

async function waitForHealth(base: string) {
  const deadline = Date.now() + WAIT_SECONDS * 1000;
  for (;;) {
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(15_000) })).ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`/health not ready after ${WAIT_SECONDS}s`);
    console.log("waiting for /health...");
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function main() {
  const base = parseBase(process.argv[2]);
  console.log(`MCP smoke test against ${base}/mcp`);
  await waitForHealth(base);

  let failed = 0;
  const step = async (name: string, run: () => Promise<string | null>) => {
    let problem: string | null;
    try {
      problem = await run();
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    console.log(`${problem ? "FAIL" : "PASS"}  ${name}${problem ? `  (${problem})` : ""}`);
    if (problem) failed++;
    return !problem;
  };

  let token = "";
  const gotToken = await step("POST /api/eval/token returns a token", async () => {
    const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(PROFILE), signal: AbortSignal.timeout(15_000) });
    const body = (await res.json()) as { token?: unknown };
    if (res.status !== 200 || typeof body.token !== "string" || !body.token.startsWith("twg_")) return `HTTP ${res.status}`;
    token = body.token;
    return null;
  });
  if (!gotToken) return finish(failed);

  await step("POST /mcp without a token is 401 with WWW-Authenticate: Bearer", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    return res.status === 401 && /^Bearer/.test(res.headers.get("www-authenticate") ?? "") ? null : `HTTP ${res.status}`;
  });

  const client = new Client({ name: "twiggy-mcp-smoke", version: "1.0.0" });
  const connected = await step("connect with the SDK client (Streamable HTTP)", async () => {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return null;
  });
  if (!connected) return finish(failed);

  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as ToolResult;
  const okOr = (r: ToolResult) => (r.isError ? `isError ${r.structuredContent?.code ?? ""}`.trim() : null);

  await step("tools/list has exactly the 8 tools, each with input and output schemas", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    if (JSON.stringify(names) !== JSON.stringify([...EXPECTED_TOOLS].sort())) return `got ${names.join(", ")}`;
    const missing = tools.filter((t) => !t.inputSchema || !t.outputSchema).map((t) => t.name);
    return missing.length ? `no schema: ${missing.join(", ")}` : null;
  });

  let restaurantId = "";
  let dishId = "";
  await step("search_restaurants returns safe veg dishes in Bengaluru", async () => {
    const r = await call("search_restaurants", { limit: 5 });
    const s = r.structuredContent;
    if (r.isError) return okOr(r);
    const dishes = (s.restaurants as { id: string; dishes: { id: string; veg_type: string; allergens: string[] }[] }[]).flatMap((x) => x.dishes.map((d) => ({ ...d, restaurant: x.id })));
    if (!dishes.length) return "no dishes";
    if (dishes.some((d) => d.veg_type !== "veg" || d.allergens.includes("peanut"))) return "an unsafe dish was returned";
    restaurantId = dishes[0]!.restaurant;
    dishId = dishes[0]!.id;
    return null;
  });

  let peanutDish = "";
  await step("get_menu lists the restaurant with a verdict per dish", async () => {
    const r = await call("get_menu", { restaurant_id: restaurantId, include_unsafe: true });
    if (r.isError) return okOr(r);
    peanutDish = (r.structuredContent.dishes as { id: string; verdict: { violations: { code: string; allergen?: string }[] } }[]).find((d) =>
      d.verdict.violations.some((v) => v.code === "ALLERGEN" && v.allergen === "peanut"),
    )?.id ?? "";
    return null;
  });

  await step("add_to_cart a peanut dish is refused with ALLERGEN_CONFLICT", async () => {
    if (!peanutDish) {
      const r = await call("get_menu", { restaurant_id: "R001", include_unsafe: true });
      peanutDish = (r.structuredContent?.dishes ?? []).find((d: { allergens: string[] | null }) => d.allergens?.includes("peanut"))?.id ?? "";
    }
    if (!peanutDish) return "no peanut dish found to try";
    const r = await call("add_to_cart", { dish_id: peanutDish, quantity: 1 });
    return r.isError && r.structuredContent?.code === "ALLERGEN_CONFLICT" ? null : "the peanut dish was not refused";
  });

  await step("add_to_cart a safe dish", async () => okOr(await call("add_to_cart", { dish_id: dishId, quantity: 1 })));
  await step("view_cart shows it with a total and ETA", async () => {
    const r = await call("view_cart");
    if (r.isError) return okOr(r);
    return r.structuredContent.lines.length === 1 && r.structuredContent.total_paise > 0 && r.structuredContent.eta ? null : "unexpected cart";
  });
  await step("place_order without a confirmation id is refused (CONFIRMATION_REQUIRED)", async () => {
    const r = await call("place_order", {});
    return r.isError && r.structuredContent?.code === "CONFIRMATION_REQUIRED" ? null : "it was not refused";
  });

  let confirmationId = "";
  await step("preview_order returns a confirmation id", async () => {
    const r = await call("preview_order");
    if (r.isError) return okOr(r);
    confirmationId = r.structuredContent.confirmation_id;
    return /^cnf_/.test(confirmationId) ? null : "no confirmation id";
  });

  let orderId = "";
  await step("place_order with that id places the order", async () => {
    const r = await call("place_order", { confirmation_id: confirmationId });
    if (r.isError) return okOr(r);
    orderId = r.structuredContent.order_id;
    return r.structuredContent.status === "PLACED" ? null : `status ${r.structuredContent.status}`;
  });
  await step("track_order reports the status and remaining time", async () => {
    const r = await call("track_order", { order_id: orderId });
    if (r.isError) return okOr(r);
    return typeof r.structuredContent.status === "string" && typeof r.structuredContent.remaining_minutes === "number" ? null : "unexpected tracking";
  });
  await step("cancel_order cancels it (or reports why not)", async () => {
    const r = await call("cancel_order", { order_id: orderId });
    if (!r.isError) return r.structuredContent.status === "CANCELLED" ? null : `status ${r.structuredContent.status}`;
    return r.structuredContent?.code === "CANCEL_NOT_ALLOWED" ? null : okOr(r);
  });

  await client.close();
  finish(failed);
}

function finish(failed: number) {
  console.log(failed ? `${failed} step(s) failed` : "all steps passed");
  process.exit(failed ? 1 : 0);
}

main().catch((err: unknown) => {
  console.error(`MCP smoke test failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
