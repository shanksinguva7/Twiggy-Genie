import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfigOrExit } from "../config";
import { createPool } from "./client";

async function main() {
  const config = loadConfigOrExit();
  const pool = createPool(config.DATABASE_URL);
  try {
    await migrate(drizzle(pool), { migrationsFolder: resolve(__dirname, "../../drizzle") });
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from drizzle.__drizzle_migrations",
    );
    console.log(`migrations up to date (${rows[0]?.n ?? 0} applied)`);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(`migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
