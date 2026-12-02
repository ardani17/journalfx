import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client";

export function createPrismaClient(log?: Prisma.PrismaClientOptions["log"]) {
  return new PrismaClient({
    adapter: {
      adapterName: "@prisma/adapter-pg",
      provider: "postgres",
      async connect() {
        const connectionString = process.env.DATABASE_URL;
        if (!connectionString) throw new Error("DATABASE_URL is required");

        const schema = new URL(connectionString).searchParams.get("schema") ?? "public";
        const adapter = new PrismaPg({
          connectionString,
          connectionTimeoutMillis: 5_000,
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
