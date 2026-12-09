CREATE INDEX "AccountTransaction_mt5_match_idx"
  ON "AccountTransaction" ("userId", "accountId", "type", "amount", "currency", "occurredAt" DESC, "id");
