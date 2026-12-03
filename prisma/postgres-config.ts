const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function resolvePostgresConnection(raw: string) {
  const url = URL.parse(raw);
  if (!url) throw new Error("DATABASE_URL is not a valid URL");

  // node-postgres uses the last host setting, falling back to the URL hostname if it is empty.
  const configuredHost = url.searchParams.getAll("host").at(-1);
  const host = (configuredHost || decodeURIComponent(url.hostname)).toLowerCase();

  return {
    connectionString: url.href,
    schema: url.searchParams.get("schema") ?? "public",
    // Explicit URL TLS settings take precedence in node-postgres.
    ssl: LOOPBACK_HOSTS.has(host) || host.startsWith("/") ? undefined : true,
  };
}

export function requireLocalTestDatabase(raw: string | undefined, databaseName?: string) {
  const database = raw ? URL.parse(raw) : null;
  const name = database?.pathname.slice(1);

  if (
    !database ||
    !["postgresql:", "postgres:"].includes(database.protocol) ||
    !LOOPBACK_HOSTS.has(database.hostname.toLowerCase()) ||
    database.searchParams.has("host") ||
    database.searchParams.has("port") ||
    (databaseName ? name !== databaseName : !name?.endsWith("_test"))
  ) {
    const expected = databaseName ? `named ${databaseName}` : "ending in _test";
    throw new Error(`Set DATABASE_URL to a local PostgreSQL database ${expected} without host or port overrides.`);
  }
}
