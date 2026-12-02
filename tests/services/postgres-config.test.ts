import assert from "node:assert/strict";
import { test } from "vitest";
import { requireLocalTestDatabase, resolvePostgresConnection } from "../../prisma/postgres-config";

const localDatabase = "postgresql://fixture:fixture@127.0.0.1:5433/horizon_journal_google_test";

test("accepts the documented local fixture database and test schema", () => {
  requireLocalTestDatabase(localDatabase, "horizon_journal_google_test");
  requireLocalTestDatabase("postgresql://[::1]/mdtp_test?schema=public");
});

test("rejects fixture destinations outside the test database scope", () => {
  for (const url of [
    undefined,
    "invalid URL",
    "https://localhost/horizon_journal_google_test",
    "postgresql://db.example.test/horizon_journal_google_test",
    "postgresql://localhost/horizon_journal_google_local",
    localDatabase + "?host=localhost",
    localDatabase + "?port=5432",
  ]) {
    assert.throws(() => requireLocalTestDatabase(url), /Set DATABASE_URL to a local PostgreSQL database/);
  }
  assert.throws(() => requireLocalTestDatabase("postgresql://localhost/another_test", "horizon_journal_google_test"));
});

test("defaults to verified TLS for external PostgreSQL while preserving explicit URL options", () => {
  const external = resolvePostgresConnection("postgresql://db.example.test/journal?schema=journal");
  assert.equal(external.ssl, true);
  assert.equal(external.schema, "journal");
  assert.equal(resolvePostgresConnection("postgresql://postgres/journal?sslmode=disable").connectionString,
    "postgresql://postgres/journal?sslmode=disable");
});

test("keeps local connections compatible without a TLS server", () => {
  for (const url of [
    localDatabase,
    "postgresql://[::1]/mdtp_test",
    "postgresql://localhost/mdtp_test?host=::1",
    "postgresql://localhost/mdtp_test?host=/var/run/postgresql",
  ]) {
    assert.equal(resolvePostgresConnection(url).ssl, undefined);
  }
});
