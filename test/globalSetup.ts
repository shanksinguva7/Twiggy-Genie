import { config } from "dotenv";
import { remoteDbRefusal } from "./helpers/dbGuard";

// Runs once before any test file. Loads .env the same way the tests do (an existing
// session variable wins), then refuses to run against a remote database.
export default function setup() {
  config({ quiet: true });
  const refusal = remoteDbRefusal(process.env.DATABASE_URL, process.env.ALLOW_REMOTE_DB_TESTS);
  if (refusal) {
    throw new Error(
      `Refusing to run tests: ${refusal}. Tests may only use a local database (localhost, 127.0.0.1, ::1). ` +
        "Unset DATABASE_URL in this session, or set ALLOW_REMOTE_DB_TESTS=1 if you really mean it.",
    );
  }
}
