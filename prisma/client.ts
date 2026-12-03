import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client";
import { resolvePostgresConnection } from "./postgres-config";

export function createPrismaClient(log?: Prisma.PrismaClientOptions["log"], queryTimeoutMs?: number) {
  return new PrismaClient({
    adapter: {
      adapterName: "@prisma/adapter-pg",
      provider: "postgres",
      async connect() {
        const raw = process.env.DATABASE_URL;
        if (!raw) throw new Error("DATABASE_URL is required");

        const { connectionString, schema, ssl } = resolvePostgresConnection(raw);
        const adapter = new PrismaPg({
          connectionString,
          ssl,
          connectionTimeoutMillis: 5_000,
          statement_timeout: queryTimeoutMs,
          query_timeout: queryTimeoutMs === undefined ? undefined : queryTimeoutMs + 1_000,
          idleTimeoutMillis: 300_000,
          async onConnect(client) {
            await client.query("SELECT set_config('search_path', quote_ident($1), false)", [schema]);
          },
        }, { schema });

        return adapter.connect();
      },
    },
    log,
  });
}
