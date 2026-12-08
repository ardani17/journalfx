BEGIN;

-- Legacy formulas treated these misconfigured system instruments' price moves as USD.
UPDATE "Trade" AS t
SET "initialRisk" = NULL, "actualR" = NULL
FROM "Instrument" AS i
WHERE t."instrumentId" = i.id AND i."ownerId" IS NULL
  AND i.symbol IN ('USDJPY', 'USDCAD') AND i."quoteCurrency" = 'USD'
  AND (t."initialRisk" IS NOT NULL OR t."actualR" IS NOT NULL);

-- Mark existing realized P&L for comparison, not correction. Old CSV imports used the manual
-- execution path (audited); XLSX imports with the same identifier supply broker net P&L directly.
INSERT INTO "AuditLog" (id, "userId", action, entity, "entityId")
SELECT 'legacy-quote-pnl:' || t.id, t."userId", 'flag-legacy-quote-pnl', 'Trade', t.id
FROM "Trade" AS t
JOIN "Instrument" AS i ON i.id = t."instrumentId"
WHERE i."ownerId" IS NULL AND i.symbol IN ('USDJPY', 'USDCAD') AND i."quoteCurrency" = 'USD'
  AND EXISTS (
    SELECT 1 FROM "TradeExecution" AS e
    WHERE e."tradeId" = t.id AND e.kind IN ('CLOSE', 'PARTIAL_CLOSE') AND e."realizedPnl" IS NOT NULL
      AND (e."externalId" IS NULL OR e."externalId" NOT LIKE 'import:%' OR EXISTS (
        SELECT 1 FROM "AuditLog" AS a
        WHERE a."userId" = t."userId" AND a.entity = 'TradeExecution' AND a."entityId" = e.id AND a.action = 'create'
      ))
  );

UPDATE "Instrument" SET "quoteCurrency" = 'JPY'
WHERE "ownerId" IS NULL AND symbol = 'USDJPY' AND "quoteCurrency" = 'USD';
UPDATE "Instrument" SET "quoteCurrency" = 'CAD'
WHERE "ownerId" IS NULL AND symbol = 'USDCAD' AND "quoteCurrency" = 'USD';

COMMIT;
