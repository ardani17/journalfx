BEGIN;

ALTER TABLE "DailyActivity" ADD COLUMN "requestScope" TEXT;

-- Old application versions omit requestScope. Keep their historical scope
-- for database compatibility. See DATABASE.md for the application cutover.
CREATE FUNCTION "set_daily_activity_request_scope"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."requestScope" IS NULL THEN
    NEW."requestScope" := NEW."dailyPlanId";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "DailyActivity_requestScope_default"
BEFORE INSERT ON "DailyActivity"
FOR EACH ROW EXECUTE FUNCTION "set_daily_activity_request_scope"();

-- Backfill after installing the trigger so concurrent older writers are covered.
UPDATE "DailyActivity" SET "requestScope" = "dailyPlanId" WHERE "requestScope" IS NULL;
ALTER TABLE "DailyActivity" ALTER COLUMN "requestScope" SET NOT NULL;
CREATE UNIQUE INDEX "DailyActivity_requestScope_requestId_key" ON "DailyActivity"("requestScope", "requestId");

COMMIT;
