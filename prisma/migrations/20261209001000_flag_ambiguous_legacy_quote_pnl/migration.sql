-- Existing closes without reliable pricing provenance merit a broker comparison.
-- A false-positive review flag is preferable to rewriting stored P&L.
INSERT INTO "AuditLog" (id, "userId", action, entity, "entityId")
SELECT 'legacy-quote-pnl:' || t.id, t."userId", 'flag-legacy-quote-pnl', 'Trade', t.id
FROM "Trade" AS t
JOIN "Instrument" AS i ON i.id = t."instrumentId"
WHERE i."ownerId" IS NULL
  AND ((i.symbol = 'USDJPY' AND i."quoteCurrency" = 'JPY') OR (i.symbol = 'USDCAD' AND i."quoteCurrency" = 'CAD'))
  AND EXISTS (
    SELECT 1 FROM "TradeExecution" AS e
    WHERE e."tradeId" = t.id AND e.kind IN ('CLOSE', 'PARTIAL_CLOSE') AND e."realizedPnl" IS NOT NULL
      AND e."createdAt" < TIMESTAMP '2026-12-08 23:59:59.999'
      AND NOT EXISTS (
        SELECT 1 FROM "AuditLog" AS a
        WHERE a."userId" = t."userId" AND a.entity = 'TradeExecution' AND a."entityId" = e.id
          AND a.action = 'create' AND jsonb_typeof(a.after->'reportedNetPnl') = 'string'
      )
  )
ON CONFLICT (id) DO NOTHING;
