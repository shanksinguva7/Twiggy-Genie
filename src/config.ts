import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { DEFAULT_SIM_SPEED } from "./services/simulator";

// Environment is validated once at startup. Error messages name the variable and the
// problem but never echo its value, so a malformed DATABASE_URL can't leak a password.

// An empty PORT= line means "unset", not port 0.
const Port = z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(1).max(65535).optional());
const unsetIfEmpty = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

// Genie's LLM. Only Google AI Studio (Gemini) is wired up; the enum is where another
// provider would go. The defaults won the 8-intent comparison on the free tier (25 Dec
// 2026): gemini-3.5-flash-lite with minimal thinking passed 7/8 with no errors, while
// gemini-3.6-flash hit 503s, a 429 quota error and timeouts, and gemini-3.8-flash was
// returning 503 "high demand".
export const GENIE_PROVIDERS = ["google"] as const;
export const DEFAULT_GENIE_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GENIE_THINKING_LEVEL = "minimal";

const EnvSchema = z
  .object({
    DATABASE_URL: z
      .string({ error: "is required (see .env.example)" })
      .min(1, { error: "is required (see .env.example)", abort: true })
      .refine((v) => /^postgres(ql)?:\/\/.+/.test(v), "must be a postgres:// or postgresql:// URL"),
    // Listen port: PORT, else WEBSITES_PORT, else 3000. Hosts inject PORT (Azure App Service
    // sets it in its Node containers); WEBSITES_PORT is Azure's name for the port it routes to.
    PORT: Port,
    WEBSITES_PORT: Port,
    // Number of reverse-proxy hops to trust for the client IP. 0 ignores X-Forwarded-For;
    // 1 behind a single platform proxy, otherwise every client shares the proxy's IP.
    TRUST_PROXY: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).max(10).default(0)),
    // Order lifecycle speed: simulated minutes per real minute (src/services/simulator.ts).
    SIM_SPEED: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number({ error: "must be a number" }).gt(0, "must be greater than 0").max(1000, "must be at most 1000").default(DEFAULT_SIM_SPEED),
    ),
    GENIE_PROVIDER: z.preprocess(unsetIfEmpty, z.enum(GENIE_PROVIDERS, { error: `must be one of: ${GENIE_PROVIDERS.join(", ")}` }).default("google")),
    GENIE_MODEL: z.preprocess(
      unsetIfEmpty,
      z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,99}$/, "must be a model id such as gemini-3.5-flash-lite").default(DEFAULT_GENIE_MODEL),
    ),
    // How much the model thinks before answering; lower is faster. Not every model accepts
    // every level (gemini-3.8-flash has no "minimal"), so set it when changing GENIE_MODEL.
    GENIE_THINKING_LEVEL: z.preprocess(
      unsetIfEmpty,
      z.enum(["minimal", "low", "medium", "high"], { error: "must be minimal, low, medium or high" }).default(DEFAULT_GENIE_THINKING_LEVEL),
    ),
    // Google AI Studio key. Optional: without it the app runs and Genie answers 503.
    GEMINI_API_KEY: z.preprocess(unsetIfEmpty, z.string().optional()),
    // Where Genie reaches the MCP server. Default: this process over loopback.
    GENIE_MCP_URL: z.preprocess(unsetIfEmpty, z.url({ protocol: /^https?$/, error: "must be an http(s) URL" }).optional()),
  })
  .transform(({ PORT, WEBSITES_PORT, ...rest }) => ({ ...rest, PORT: PORT ?? WEBSITES_PORT ?? 3000 }));

export type Config = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: NodeJS.ProcessEnv = loadEnvFile()): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(env)"}: ${i.message}`);
    throw new ConfigError(`Invalid environment configuration:\n${issues.join("\n")}`);
  }
  return parsed.data;
}

function loadEnvFile(): NodeJS.ProcessEnv {
  loadDotenv({ quiet: true });
  return process.env;
}

// For entry points: print a config error cleanly and exit instead of a stack trace.
export function loadConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}
