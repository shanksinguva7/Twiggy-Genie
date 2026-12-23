import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Show console output from passing tests too, so the DB-skip banner is never hidden.
    silent: false,
    // Aborts the whole run if DATABASE_URL points at a non-local database.
    globalSetup: ["test/globalSetup.ts"],
  },
});
