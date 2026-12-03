import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { requireLocalTestDatabase } from "./prisma/postgres-config";

if (process.env.RUN_DB_TESTS === "1") requireLocalTestDatabase(process.env.DATABASE_URL);

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    exclude: ["node_modules/**", ".next/**", "e2e/**"],
  },
});
