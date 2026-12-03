CREATE TYPE "DailyActivityPriority" AS ENUM ('HIGH', 'MEDIUM', 'LOW');

ALTER TABLE "User" ADD COLUMN "taskIdentity" TEXT;
ALTER TABLE "DailyActivityType" ADD COLUMN "color" TEXT NOT NULL DEFAULT '#94A3B8';
ALTER TABLE "DailyActivity"
  ADD COLUMN "priority" "DailyActivityPriority" NOT NULL DEFAULT 'MEDIUM',
  ADD COLUMN "isTwoMinute" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "habitStacking" TEXT;
