import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;

export function createPool(databaseUrl: string): Pool {
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 2000, max: 10 });
  // Without this listener an idle-client error (e.g. Postgres restarting) crashes the process.
  // Only the message is logged; pg error messages don't contain the password.
  pool.on("error", (err) => console.error(`postgres pool error: ${err.message}`));
  return pool;
}

export const createDb = (pool: Pool): Db => drizzle(pool, { schema });

export async function pingDb(pool: Pool): Promise<boolean> {
  try {
    await pool.query("select 1");
    return true;
  } catch {
    return false;
  }
}
