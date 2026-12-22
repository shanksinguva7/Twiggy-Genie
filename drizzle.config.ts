import { config } from "dotenv";
import { defineConfig } from "drizzle-kit";

config({ quiet: true });

// `drizzle-kit generate` needs only the schema. Migrations are applied by
// src/db/migrate.ts (npm run db:migrate), which validates DATABASE_URL first.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
});
