// Tests may only touch a database on this machine. A DATABASE_URL pointing anywhere else
// (Neon, Azure, ...) aborts the whole run unless ALLOW_REMOTE_DB_TESTS=1. Messages never
// include the URL or its host.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// Returns why the URL is refused, or null when tests may use it.
export function remoteDbRefusal(url: string | undefined, allowRemote: string | undefined): string | null {
  if (!url || allowRemote === "1") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "DATABASE_URL is not a parseable URL";
  }
  // libpq-style ?host= overrides the authority, so both must be local.
  const hosts = [parsed.hostname, ...parsed.searchParams.getAll("host")];
  if (hosts.every((h) => LOCAL_HOSTS.has(h.toLowerCase()))) return null;
  return "DATABASE_URL points at a non-local host";
}
