ALTER TABLE "Project" ADD COLUMN "activeGoalPlan" JSONB;

ALTER TABLE "RoadmapMilestoneAchievement"
    ALTER COLUMN "amount" TYPE DECIMAL(36,18),
    ALTER COLUMN "balanceAtHit" TYPE DECIMAL(36,18);
