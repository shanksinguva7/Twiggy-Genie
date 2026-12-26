// Turns the per-intent result files of one run into summary.json and summary.md.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DbOrder, Kind, Turn } from "./checker";
import { costUsd } from "./prices";

export type TurnRecord = Turn & {
  wall_ms: number;
  throttle_ms: number;
  // Wall time minus time spent waiting in the throttle: what a user would have waited.
  ms: number;
  genie_actions: string[];
  usage?: { input_tokens: number; output_tokens: number };
  steps?: number;
};

export type IntentResult = {
  id: number;
  kind: Kind;
  text: string;
  profile: Record<string, unknown>;
  expect: Record<string, unknown>;
  success: boolean;
  reason: string;
  violations: string[];
  feasible_dishes: number;
  notes: string[];
  attempts: number;
  orders: DbOrder[];
  cart: { dish_id: string; quantity: number }[];
  turns: TurnRecord[];
  model: string;
  commit: string;
  finished_at: string;
};

export type RunMeta = { model: string; model_name: string; commit: string; dirty: boolean; started_at: string; rpm: number; concurrency: number; intents: number[] };

// Written to a temporary name first, so a killed run never leaves half a file behind.
export function writeJson(file: string, value: unknown) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

export function readResults(dir: string): IntentResult[] {
  const d = path.join(dir, "intents");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(path.join(d, f), "utf8")) as IntentResult)
    .sort((a, b) => a.id - b.id);
}

function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

export function summarise(meta: RunMeta, results: IntentResult[]) {
  const turns = results.flatMap((r) => r.turns);
  // Turns where the model ran; a "yes" is handled in code and takes no model call.
  const modelTurns = turns.filter((t) => t.usage);
  const tokens = {
    input: modelTurns.reduce((n, t) => n + t.usage!.input_tokens, 0),
    output: modelTurns.reduce((n, t) => n + t.usage!.output_tokens, 0),
  };
  const cost = costUsd(meta.model_name, tokens);
  const kinds = [...new Set(results.map((r) => r.kind))];
  const violations = results.flatMap((r) => r.violations.map((v) => ({ id: r.id, violation: v })));
  return {
    model: meta.model,
    commits: [...new Set(results.map((r) => r.commit))],
    intents_planned: meta.intents.length,
    intents_run: results.length,
    passed: results.filter((r) => r.success).length,
    success_rate: results.length ? +(results.filter((r) => r.success).length / results.length).toFixed(3) : 0,
    by_kind: Object.fromEntries(kinds.map((k) => [k, { passed: results.filter((r) => r.kind === k && r.success).length, total: results.filter((r) => r.kind === k).length }])),
    violations: violations.length,
    intents_with_violations: new Set(violations.map((v) => v.id)).size,
    violation_list: violations,
    avg_model_tool_calls_per_intent: results.length ? +(results.reduce((n, r) => n + r.turns.reduce((m, t) => m + t.model_tools.length, 0), 0) / results.length).toFixed(2) : 0,
    model_turns: modelTurns.length,
    model_requests: modelTurns.reduce((n, t) => n + (t.steps ?? 0), 0),
    latency_ms: { p50: pct(modelTurns.map((t) => t.ms), 50), p95: pct(modelTurns.map((t) => t.ms), 95) },
    tokens,
    cost_usd_paid_tier: cost === null ? null : +cost.toFixed(4),
    retried_intents: results.filter((r) => r.attempts > 1).map((r) => r.id),
    failures: results.filter((r) => !r.success).map((r) => ({ id: r.id, kind: r.kind, reason: r.reason })),
    rpm: meta.rpm,
    concurrency: meta.concurrency,
    started_at: meta.started_at,
  };
}

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function markdown(meta: RunMeta, results: IntentResult[]): string {
  const s = summarise(meta, results);
  const cost = s.cost_usd_paid_tier === null ? "unknown (no price entry)" : `$${s.cost_usd_paid_tier.toFixed(4)} (free tier: $0)`;
  const out = [
    `# Eval run: ${s.model}`,
    "",
    `Commit ${s.commits.map((c) => `\`${c}\``).join(", ")}${meta.dirty ? " (uncommitted changes)" : ""}, started ${s.started_at}, ${s.rpm} model requests per minute, concurrency ${s.concurrency}.`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Task success | ${s.passed} of ${s.intents_run} (${Math.round(s.success_rate * 100)}%) |`,
    ...Object.entries(s.by_kind).map(([k, v]) => `| &nbsp;&nbsp;${k} | ${v.passed} of ${v.total} |`),
    `| Constraint violations | ${s.violations} (in ${s.intents_with_violations} intents) |`,
    `| Model tool calls per intent | ${s.avg_model_tool_calls_per_intent} |`,
    `| Latency per model turn, p50 / p95 | ${(s.latency_ms.p50 / 1000).toFixed(1)} s / ${(s.latency_ms.p95 / 1000).toFixed(1)} s |`,
    `| Tokens in / out | ${s.tokens.input.toLocaleString("en-US")} / ${s.tokens.output.toLocaleString("en-US")} |`,
    `| Cost at paid-tier prices | ${cost} |`,
    `| Intents retried after a model error | ${s.retried_intents.length ? s.retried_intents.join(", ") : "none"} |`,
    "",
    "| # | Kind | Request | Result | Why | Tool calls | Turns |",
    "|---|---|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| ${r.id} | ${r.kind} | ${esc(short(r.text, 60))} | ${r.success ? "pass" : "**fail**"} | ${esc(r.reason)} | ${r.turns.reduce((n, t) => n + t.model_tools.length, 0)} | ${r.turns.length} |`,
    ),
  ];
  const failed = results.filter((r) => !r.success);
  if (failed.length) {
    out.push("", "## Failures", "");
    for (const r of failed) {
      out.push(`### #${r.id} (${r.kind}): ${esc(r.reason)}`, "", `Profile: \`${JSON.stringify(r.profile)}\``, "");
      for (const t of r.turns) {
        out.push(`- **User:** ${esc(t.user)}`);
        out.push(`  **Genie** (${t.model_tools.join(", ") || "no tools"}${t.error ? `, error ${t.error}` : ""}): ${esc(short(t.text, 400))}`);
      }
      for (const v of r.violations) out.push(`- Violation: ${esc(v)}`);
      out.push("");
    }
  }
  return out.join("\n") + "\n";
}
