import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Show console output from passing tests too, so the DB-skip banner is never hidden.
    silent: false,
  },
});
