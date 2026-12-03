BEGIN;

CREATE TABLE "RoadmapGoalScenario" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "plan" JSONB NOT NULL,
    "firstAppliedAt" TIMESTAMP(3),

    CONSTRAINT "RoadmapGoalScenario_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RoadmapGoalScenario_projectId_fkey"
        FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "RoadmapGoalScenario_projectId_firstAppliedAt_idx"
    ON "RoadmapGoalScenario"("projectId", "firstAppliedAt");

ALTER TABLE "Project" ADD COLUMN "activeGoalScenarioId" TEXT;

INSERT INTO "RoadmapGoalScenario" ("id", "projectId", "plan")
SELECT 'migrated-' || "id", "id", "activeGoalPlan"
FROM "Project"
WHERE "activeGoalPlan" IS NOT NULL;

UPDATE "Project" SET "activeGoalScenarioId" = 'migrated-' || "id", "activeScenarioId" = NULL
WHERE "activeGoalPlan" IS NOT NULL;

CREATE UNIQUE INDEX "Project_activeGoalScenarioId_key" ON "Project"("activeGoalScenarioId");

ALTER TABLE "Project" ADD CONSTRAINT "Project_activeGoalScenarioId_fkey"
    FOREIGN KEY ("activeGoalScenarioId") REFERENCES "RoadmapGoalScenario"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Project" DROP COLUMN "activeGoalPlan";

COMMIT;
