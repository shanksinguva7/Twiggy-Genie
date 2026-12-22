import { config as loadDotenv } from "dotenv";
import { z } from "zod";

// Environment is validated once at startup. Error messages name the variable and the
// problem but never echo its value, so a malformed DATABASE_URL can't leak a password.

const EnvSchema = z.object({
  DATABASE_URL: z
    .string({ error: "is required (see .env.example)" })
    .min(1, { error: "is required (see .env.example)", abort: true })
    .refine((v) => /^postgres(ql)?:\/\/.+/.test(v), "must be a postgres:// or postgresql:// URL"),
  // An empty PORT= line means "use the default", not port 0.
  PORT: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(1).max(65535).default(3000)),
  // Number of reverse-proxy hops to trust for the client IP. 0 ignores X-Forwarded-For;
  // 1 behind a single platform proxy (Railway, Render), otherwise every client shares the proxy's IP.
  TRUST_PROXY: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).max(10).default(0)),
});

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
