import type { CompoundingScenario, Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api";
import { goalPlanSchema, simulateGoalCompounding, type GoalPlan } from "@/lib/finance/goal-compounding";
import { ledgerMilestones, projectedGoalMilestones, projectedMilestones, roadmapAmounts } from "@/lib/finance/roadmap";
import { D, tradingAmountToUsd, type Decimal } from "@/lib/money";
import { audit } from "@/server/audit";
import { prisma } from "@/server/db";
import { getDefaultProject } from "./projects";
import { getScenario, runSimulation, savedScenarioParameters } from "./scenarios";
import { ROADMAP_AMOUNTS } from "./users";

type RoadmapProject = Pick<Awaited<ReturnType<typeof getDefaultProject>>, "initialCapital" | "targetAmount" | "milestones">;
type RoadmapReader = Pick<Prisma.TransactionClient, "compoundingScenario" | "roadmapGoalScenario" | "accountTransaction" | "roadmapMilestoneAchievement">;
type RoadmapSelection = { scenarioId: string | null } | { goalScenarioId: string } | { goalPlan: GoalPlan };

function projectScenario(db: RoadmapReader, userId: string, projectId: string, id: string | null) {
  return id ? db.compoundingScenario.findFirst({ where: { id, userId, projectId } }) : null;
}

function projectGoalScenario(db: RoadmapReader, projectId: string, id: string | null) {
  return id ? db.roadmapGoalScenario.findFirst({ where: { id, projectId } }) : null;
}

export async function getActiveRoadmapGoal(project: { id: string; activeGoalScenarioId: string | null }) {
  const scenario = await projectGoalScenario(prisma, project.id, project.activeGoalScenarioId);
  return goalPlanSchema.safeParse(scenario?.plan).data;
}

function roadmapPlan(project: RoadmapProject, scenario: CompoundingScenario | null, goal?: GoalPlan) {
  if (goal) {
    const initial = D(goal.input.capital);
    const target = D(goal.input.target);
    return { kind: "goal" as const, goal, target, initial, milestones: roadmapAmounts(target, ROADMAP_AMOUNTS, initial) };
  }

  const parameters = scenario ? savedScenarioParameters(scenario) : {
    initialCapital: project.initialCapital.toString(),
    targetAmount: project.targetAmount.toString(),
    returnPerCycle: 5,
    frequency: "WEEKLY" as const,
    wdMode: "NONE" as const,
    costPerCycle: 0,
  };
  const target = D(parameters.targetAmount);
  const initial = D(parameters.initialCapital);
  const milestones = scenario
    ? roadmapAmounts(target, ROADMAP_AMOUNTS, initial)
    : roadmapAmounts(target, project.milestones.map((milestone) => milestone.amount.toString()));
  return { kind: "cycle" as const, parameters, target, initial, milestones };
}

function roadmapProjection(plan: ReturnType<typeof roadmapPlan>) {
  if (plan.kind === "goal") {
    const { input, seed } = plan.goal;
    const result = simulateGoalCompounding(input, seed);
    return {
      projection: {
        kind: plan.kind,
        input,
        reachedCount: result.reachedCount,
        ruinedCount: result.ruinedCount,
        medianTrades: result.timePercentiles?.[1] ?? null,
      },
      estimates: projectedGoalMilestones(plan.milestones, input.capital, result)
        .map(({ amount, trade }) => ({ amount, step: trade })),
    };
  }

  const { result } = runSimulation(plan.parameters);
  return {
    projection: {
      kind: plan.kind,
      parameters: plan.parameters,
      reached: result.reached,
      cyclesCount: result.cyclesCount,
    },
    estimates: projectedMilestones(plan.milestones, plan.initial, result)
      .map(({ amount, cycle }) => ({ amount, step: cycle })),
  };
}

async function projectProgress(db: RoadmapReader, userId: string, projectId: string, amounts: Decimal[]) {
  const [entries, history] = await Promise.all([
    db.accountTransaction.findMany({
      where: { userId, account: { projectId, userId }, occurredAt: { lte: new Date() } },
      orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      select: { amount: true, currency: true, occurredAt: true },
    }),
    db.roadmapMilestoneAchievement.findMany({
      where: { projectId },
      select: { amount: true, achievedAt: true },
    }),
  ]);
  const achieved = new Map(history.map((hit) => [hit.amount.toString(), hit.achievedAt]));
  const pending = amounts.filter((amount) => !achieved.has(amount.toString()));
  const { balance, hits } = ledgerMilestones(pending, entries.map((entry) => ({
    occurredAt: entry.occurredAt, amount: tradingAmountToUsd(entry.amount, entry.currency),
  })));
  if (hits.length > 0) {
    await db.roadmapMilestoneAchievement.createMany({
      data: hits.map((hit) => ({ ...hit, projectId })),
      skipDuplicates: true,
    });
    for (const hit of hits) achieved.set(hit.amount.toString(), hit.achievedAt);
  }
  return { balance, achieved };
}

async function lockRoadmap(tx: Prisma.TransactionClient, projectId: string) {
  const key = `roadmap:${projectId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

export async function setActiveRoadmapPlan(userId: string, selection: RoadmapSelection) {
  const { id: projectId } = await getDefaultProject(userId);
  return prisma.$transaction(async (tx) => {
    await lockRoadmap(tx, projectId);
    const project = await tx.project.findFirst({
      where: { id: projectId, userId, isDefault: true, isActive: true },
      include: { milestones: true },
    });
    if (!project) throw new ApiError(404, "Project tidak ditemukan");
    const scenarioId = "scenarioId" in selection ? selection.scenarioId : null;
    const scenario = await projectScenario(tx, userId, projectId, scenarioId);
    if (scenarioId && !scenario) throw new ApiError(404, "Skenario tidak ditemukan");

    let goalScenarioId: string | null = null;
    if ("goalScenarioId" in selection) {
      const selected = await projectGoalScenario(tx, projectId, selection.goalScenarioId);
      if (!selected || !goalPlanSchema.safeParse(selected.plan).success) throw new ApiError(404, "Skenario tidak ditemukan");
      goalScenarioId = selected.id;
    } else if ("goalPlan" in selection) {
      const plan = selection.goalPlan;
      const existing = await tx.roadmapGoalScenario.findFirst({
        where: { projectId, plan: { equals: plan } },
        select: { id: true },
      });
      const saved = existing ?? await tx.roadmapGoalScenario.create({
        data: { projectId, plan, firstAppliedAt: new Date() },
        select: { id: true },
      });
      goalScenarioId = saved.id;
    }

    if (project.activeGoalScenarioId !== goalScenarioId || project.activeScenarioId !== scenarioId) {
      const [outgoing, outgoingGoal] = await Promise.all([
        projectScenario(tx, userId, projectId, project.activeScenarioId),
        projectGoalScenario(tx, projectId, project.activeGoalScenarioId),
      ]);
      const outgoingPlan = roadmapPlan(project, outgoing, goalPlanSchema.safeParse(outgoingGoal?.plan).data);
      await projectProgress(tx, userId, projectId, outgoingPlan.milestones);
      await tx.project.update({
        where: { id: projectId },
        data: { activeScenarioId: scenarioId, activeGoalScenarioId: goalScenarioId },
      });
    }
    return goalScenarioId
      ? { activeScenarioId: null, activeGoalPlan: true, activeGoalScenarioId: goalScenarioId }
      : { activeScenarioId: scenarioId };
  });
}

export async function deleteScenario(userId: string, id: string, req?: Request) {
  const scenario = await getScenario(userId, id);
  if (!scenario) throw new ApiError(404, "Skenario tidak ditemukan");
  await prisma.$transaction(async (tx) => {
    await lockRoadmap(tx, scenario.projectId);
    const project = await tx.project.findFirst({
      where: { id: scenario.projectId, userId, activeScenarioId: id },
      include: { milestones: true },
    });
    if (project) await projectProgress(tx, userId, project.id, roadmapPlan(project, scenario).milestones);
    const deleted = await tx.compoundingScenario.deleteMany({ where: { id, userId } });
    if (deleted.count === 0) throw new ApiError(404, "Skenario tidak ditemukan");
  });
  await audit({ userId, action: "delete", entity: "CompoundingScenario", entityId: id, req });
}

export async function getRoadmap(userId: string) {
  const project = await getDefaultProject(userId);
  const [scenario, options, savedGoals] = await Promise.all([
    projectScenario(prisma, userId, project.id, project.activeScenarioId),
    prisma.compoundingScenario.findMany({
      where: { userId, projectId: project.id },
      select: { id: true, name: true },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    }),
    prisma.roadmapGoalScenario.findMany({
      where: { projectId: project.id },
      select: { id: true, plan: true, firstAppliedAt: true },
      orderBy: [{ firstAppliedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
    }),
  ]);
  const goals = savedGoals.flatMap(({ id, plan, firstAppliedAt }) => {
    const parsed = goalPlanSchema.safeParse(plan);
    return parsed.success ? [{ id, plan: parsed.data, firstAppliedAt }] : [];
  });
  const activeGoal = goals.find(({ id }) => id === project.activeGoalScenarioId);
  const plan = roadmapPlan(project, scenario, activeGoal?.plan);
  const { balance, achieved } = await projectProgress(prisma, userId, project.id, plan.milestones);
  for (const milestone of project.milestones) {
    const key = milestone.amount.toString();
    if (milestone.achievedAt && !achieved.has(key)) achieved.set(key, milestone.achievedAt);
  }
  const { projection, estimates } = roadmapProjection(plan);
  const milestones = estimates
    .map((milestone) => ({ ...milestone, achievedAt: achieved.get(milestone.amount.toString()) ?? null }));
  return {
    scenario: scenario && { id: scenario.id, name: scenario.name },
    options,
    activeGoalScenarioId: activeGoal?.id ?? null,
    goalScenarios: goals.map(({ id, plan, firstAppliedAt }) => ({ id, target: plan.input.target, firstAppliedAt })),
    target: plan.target,
    initial: plan.initial,
    projection,
    balance,
    milestones,
    history: [...achieved].map(([amount, achievedAt]) => ({ amount: D(amount), achievedAt }))
      .sort((left, right) => right.achievedAt.getTime() - left.achievedAt.getTime() || left.amount.cmp(right.amount)),
  };
}
