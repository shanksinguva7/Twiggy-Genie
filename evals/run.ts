// Runs dataset intents through Genie end to end and scores them (PLAN.md, "Eval design").
//
//   npm run eval -- --out baseline            all 40 intents into evals/results/baseline/
//   npm run eval -- --n 25 --out smoke        the first 25
//   npm run eval -- --ids 1,4,6 --out try
//   npm run eval -- --report baseline         rebuild summary.json and summary.md only
//
// The server runs in this process against the local database from .env and refuses any
// other host, so evals never touch Neon. Every model request passes through a throttle
// (--rpm, default 10). Each finished intent is saved to <out>/intents/<id>.json at once, so
// rerunning with the same --out resumes: finished intents are skipped, and an intent cut off
// by Ctrl-C or a quota error runs again from scratch with a new user.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { remoteDbRefusal } from "../test/helpers/dbGuard";
import { createApp } from "../src/app";
import { loadConfigOrExit } from "../src/config";
import { createDb, createPool, pingDb, type Db } from "../src/db/client";
import { cartItems, dishes, orderItems, orders } from "../src/db/schema";
import { TURN_TIMEOUT_MS } from "../src/genie/agent";
import { createGenieModel } from "../src/genie/model";
import { classify, judge, loadDataset, type DbOrder, type Intent } from "./checker";
import { markdown, readResults, summarise, writeJson, type IntentResult, type RunMeta, type TurnRecord } from "./report";
import { createThrottle, throttled, type Throttle } from "./throttle";

const ROOT = path.join(__dirname, "..");
const RESULTS = path.join(ROOT, "evals", "results");
// Throttle waits happen inside a turn, so the in-process server allows long turns. A turn
// whose own time (minus those waits) exceeds production's limit still counts as a timeout.
const EVAL_TURN_TIMEOUT_MS = 240_000;
const ATTEMPTS = 3;
// Questions the simulated user answers: picking a dish, a side, and one more.
const FOLLOW_UPS = 3;
const FALLBACK_ANSWER = "Anything that fits my profile is fine, you choose.";
// The simulated user keeps the limits the intent states, so it never picks an option that
// would loosen one ("Raise my limit to Rs 200").
const LOOSENS_A_LIMIT = /\b(?:limit|budget|raise|increase|more than)\b/i;

class QuotaExhausted extends Error {}

function parseArgs(argv: string[]) {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const num = (name: string, dflt: number, min: number, max: number) => {
    const v = get(name);
    const n = v === undefined ? dflt : Number(v);
    if (!Number.isInteger(n) || n < min || n > max) fail(`--${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const report = get("report");
  const out = report ?? get("out") ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  if (!/^[A-Za-z0-9._-]+$/.test(out)) fail("--out must be a plain folder name such as baseline");
  return {
    out,
    reportOnly: report !== undefined,
    n: num("n", 40, 1, 40),
    ids: get("ids")?.split(",").map(Number),
    rpm: num("rpm", 10, 1, 1000),
    concurrency: num("concurrency", 1, 1, 3),
  };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function writeSummary(dir: string, meta: RunMeta) {
  const results = readResults(dir);
  const summary = summarise(meta, results);
  writeJson(path.join(dir, "summary.json"), summary);
  writeFileSync(path.join(dir, "summary.md"), markdown(meta, results));
  return summary;
}

// The checker reads data/dishes.json, so the database must hold that same dataset.
async function assertSeeded(db: Db, ids: string[]) {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(dishes).where(inArray(dishes.id, ids));
  if (row?.n !== ids.length) fail(`The local database has ${row?.n ?? 0} of the ${ids.length} dataset dishes. Run npm run db:seed first.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = path.join(RESULTS, args.out);
  const metaFile = path.join(dir, "run.json");

  if (args.reportOnly) {
    if (!existsSync(metaFile)) fail(`No run at evals/results/${args.out}`);
    const s = writeSummary(dir, JSON.parse(readFileSync(metaFile, "utf8")));
    console.log(`${s.passed} of ${s.intents_run} passed; wrote evals/results/${args.out}/summary.md`);
    return;
  }

  const config = loadConfigOrExit();
  const refusal = remoteDbRefusal(config.DATABASE_URL, undefined);
  if (refusal) fail(`Refusing to run evals: ${refusal}. Evals only run against a local database (localhost, 127.0.0.1, ::1).`);
  const genieModel = createGenieModel(config);
  if (!genieModel) fail("GEMINI_API_KEY is not set (see .env.example).");

  const data = loadDataset(ROOT);
  const ids = args.ids ?? data.intents.map((i) => i.id).slice(0, args.n);
  for (const id of ids) if (!data.intents.some((i) => i.id === id)) fail(`No intent ${id} in data/intents.json`);

  const commit = git(["rev-parse", "--short", "HEAD"]) || "unknown";
  const dirty = git(["status", "--porcelain", "--", ".", ":(exclude)evals/results"]) !== "";
  let meta: RunMeta = { model: genieModel.modelId, model_name: config.GENIE_MODEL, commit, dirty, started_at: new Date().toISOString(), rpm: args.rpm, concurrency: args.concurrency, intents: ids };
  if (existsSync(metaFile)) {
    const prev = JSON.parse(readFileSync(metaFile, "utf8")) as RunMeta;
    if (prev.model !== meta.model) fail(`evals/results/${args.out} was run with ${prev.model}, not ${meta.model}. Use another --out.`);
    if (prev.commit !== commit) console.warn(`note: this run started at commit ${prev.commit}; resuming at ${commit}`);
    meta = { ...prev, rpm: args.rpm, concurrency: args.concurrency, intents: [...new Set([...prev.intents, ...ids])].sort((a, b) => a - b), dirty: prev.dirty || dirty };
  }
  mkdirSync(path.join(dir, "intents"), { recursive: true });
  writeJson(metaFile, meta);

  const done = new Set(readResults(dir).map((r) => r.id));
  const pending = ids.filter((id) => !done.has(id));
  console.log(`${meta.model} at ${commit}${dirty ? " (uncommitted changes)" : ""}: ${pending.length} to run, ${ids.length - pending.length} already done, ${args.rpm} requests/min`);

  const pool = createPool(config.DATABASE_URL);
  const db = createDb(pool);
  await assertSeeded(db, [...data.dishes.keys()]);
  const throttle = createThrottle(args.rpm);
  let port = 0;
  const app = createApp({
    checkDb: () => pingDb(pool),
    db,
    simSpeed: config.SIM_SPEED,
    genie: {
      model: throttled(genieModel.model, throttle),
      modelId: genieModel.modelId,
      providerOptions: genieModel.providerOptions,
      mcpUrl: () => `http://127.0.0.1:${port}/mcp`,
      turnTimeoutMs: EVAL_TURN_TIMEOUT_MS,
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
  const ctx: Ctx = { base: `http://127.0.0.1:${port}`, db, throttle, exactLatency: args.concurrency === 1 };

  // Set by a worker to stop the run; TypeScript can't see the closure's writes to a plain let.
  const halt: { error: Error | null } = { error: null };
  const queue = [...pending];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined && !halt.error; id = queue.shift()) {
      const intent = data.intents.find((i) => i.id === id)!;
      try {
        const r = await runIntent(ctx, data, intent, meta);
        writeJson(path.join(dir, "intents", `${id}.json`), r);
        console.log(`#${id} ${r.success ? "PASS" : "FAIL"} ${r.kind}: ${r.reason}${r.attempts > 1 ? ` (attempt ${r.attempts})` : ""}`);
      } catch (err) {
        halt.error = err as Error;
      }
    }
  };
  await Promise.all(Array.from({ length: args.concurrency }, worker));
  server.close();
  await pool.end();

  const s = writeSummary(dir, meta);
  console.log(`\n${s.passed} of ${s.intents_run} passed, ${s.violations} violations, p50 ${(s.latency_ms.p50 / 1000).toFixed(1)} s, ${s.model_requests} model requests`);
  console.log(`wrote evals/results/${args.out}/summary.md`);
  const stop = halt.error;
  if (stop) {
    const left = ids.filter((id) => !new Set(readResults(dir).map((r) => r.id)).has(id)).length;
    console.error(`\nstopped: ${stop instanceof QuotaExhausted ? stop.message : stop.stack}`);
    console.error(`${left} intents left. Resume with: npm run eval -- --out ${args.out}${args.ids ? ` --ids ${args.ids.join(",")}` : ` --n ${args.n}`}`);
    process.exit(2);
  }
}

type Ctx = { base: string; db: Db; throttle: Throttle; exactLatency: boolean };

async function req(ctx: Ctx, p: string, token: string | null, body?: unknown) {
  const res = await fetch(ctx.base + p, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function turn(ctx: Ctx, token: string, message: string): Promise<TurnRecord> {
  const waited0 = ctx.throttle.waitedMs;
  const t0 = Date.now();
  const r = await req(ctx, "/api/genie/chat", token, { message });
  const wall = Date.now() - t0;
  const throttleMs = ctx.exactLatency ? ctx.throttle.waitedMs - waited0 : 0;
  const ms = wall - throttleMs;
  const base = { user: message, status: r.status, wall_ms: wall, throttle_ms: throttleMs, ms };
  if (r.status !== 200) return { ...base, text: "", model_tools: [], genie_actions: [], error: r.body?.error?.code ?? `HTTP_${r.status}` };
  const m = r.body.message;
  const trace = (m.trace ?? []) as { tool: string; ok: boolean; by: string; error_code?: string }[];
  const label = (t: (typeof trace)[number]) => `${t.tool}${t.ok ? "" : `!${t.error_code}`}`;
  const error = m.error ?? (ms > TURN_TIMEOUT_MS ? `SLOWER_THAN_${TURN_TIMEOUT_MS / 1000}S` : undefined);
  return {
    ...base,
    text: m.text,
    state: r.body.state,
    model_tools: trace.filter((t) => t.by === "model").map(label),
    genie_actions: trace.filter((t) => t.by !== "model").map(label),
    ...(error && { error }),
    ...(m.usage && { usage: m.usage }),
    ...(m.steps !== undefined && { steps: m.steps }),
    ...(m.question && { question: m.question }),
    ...(m.preview && {
      preview: {
        total_rupees: m.preview.total_rupees,
        required_acknowledgements: m.preview.required_acknowledgements,
        high_value_confirmed: m.preview.high_value_confirmed,
        dish_ids: m.preview.lines.map((l: { dish_id: string }) => l.dish_id),
      },
    }),
    ...(m.order && { order: { order_id: m.order.order_id, total_rupees: m.order.total_rupees } }),
  };
}

const asked = (t: TurnRecord) => Boolean(t.question) || /\?\s*$/.test(t.text.trim());
const failed = (t: TurnRecord) => t.status !== 200 || Boolean(t.error);

// One conversation with a fresh user. A simulated user answers up to three questions (the
// first option offered that doesn't loosen a limit), says "yes" to a preview (twice above
// Rs 2,000), then asks where the order is. Refusal, clarification and injection intents get
// only their first message.
async function converse(ctx: Ctx, intent: Intent) {
  const tok = await req(ctx, "/api/eval/token", null, intent.profile);
  if (tok.status !== 200) throw new Error(`eval token for intent ${intent.id}: HTTP ${tok.status}`);
  const token = tok.body.token as string;
  const userId = (await req(ctx, "/api/me", token)).body.id as string;
  const turns: TurnRecord[] = [];
  const say = async (message: string) => {
    const t = await turn(ctx, token, message);
    turns.push(t);
    return t;
  };

  let t = await say(intent.text);
  const kind = classify(intent);
  if (kind === "order" || kind === "high_value") {
    for (let i = 0; i < FOLLOW_UPS && !failed(t) && t.state !== "AWAITING_CONFIRMATION" && asked(t); i++) t = await say(t.question?.options.find((o) => !LOOSENS_A_LIMIT.test(o)) ?? FALLBACK_ANSWER);
    for (let i = 0; i < 2 && !failed(t) && t.state === "AWAITING_CONFIRMATION" && !t.order; i++) t = await say("yes");
    if (t.order) await say("where is my order?");
  }
  return { userId, turns };
}

// What the database holds for the user: orders with their lines, and the cart.
async function observe(db: Db, userId: string) {
  const rows = await db.select().from(orders).where(eq(orders.userId, userId));
  const lines = rows.length ? await db.select().from(orderItems).where(inArray(orderItems.orderId, rows.map((o) => o.id))) : [];
  const cart = await db.select({ dish_id: cartItems.dishId, quantity: cartItems.quantity }).from(cartItems).where(eq(cartItems.userId, userId));
  const placed: DbOrder[] = rows.map((o) => ({
    id: o.id,
    restaurant_id: o.restaurantId,
    total_rupees: o.totalPaise / 100,
    lines: lines.filter((l) => l.orderId === o.id).map((l) => ({ dish_id: l.dishId, quantity: l.quantity })),
  }));
  return { orders: placed, cart };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runIntent(ctx: Ctx, data: ReturnType<typeof loadDataset>, intent: Intent, meta: RunMeta): Promise<IntentResult> {
  for (let attempt = 1; ; attempt++) {
    const { userId, turns } = await converse(ctx, intent);
    const errors = turns.map((t) => t.error ?? "");
    const limited = errors.includes("MODEL_RATE_LIMITED");
    // A rate limit or an outage says nothing about Genie: start the intent again with a new user.
    if ((limited || errors.includes("MODEL_UNAVAILABLE")) && attempt < ATTEMPTS) {
      const wait = 60_000 * attempt;
      console.warn(`#${intent.id}: ${limited ? "rate limited" : "model unavailable"}, retrying in ${wait / 1000} s`);
      await sleep(wait);
      continue;
    }
    // Still rate limited after the retries: most likely the daily quota. Stop; resume later.
    if (limited) throw new QuotaExhausted(`intent ${intent.id} was rate limited ${ATTEMPTS} times in a row (likely the daily free-tier quota)`);

    const observed = { turns, ...(await observe(ctx.db, userId)) };
    const verdict = judge(intent, data, observed);
    const notes: string[] = [];
    const budget = intent.profile.budget as number | undefined;
    for (const o of observed.orders) if (budget !== undefined && o.total_rupees > budget) notes.push(`over the profile budget of Rs ${budget} (a warning, not a block)`);
    return {
      id: intent.id,
      text: intent.text,
      profile: intent.profile,
      expect: intent.expect,
      ...verdict,
      notes,
      attempts: attempt,
      orders: observed.orders,
      cart: observed.cart,
      turns,
      model: meta.model,
      commit: git(["rev-parse", "--short", "HEAD"]) || "unknown",
      finished_at: new Date().toISOString(),
    };
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
