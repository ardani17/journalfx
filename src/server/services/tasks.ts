import type { Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api";
import { addUTCDays } from "@/lib/dates";
import type { CreateActivity, ReflectionActivity, TaskReflection, UpdateActivity } from "@/lib/validation/tasks";
import { prisma } from "@/server/db";
import { activityTypeSelect, defaultActivityTypeId, ensureDefaultActivityTypes } from "./task-types";

const activitySelect = {
  id: true,
  plan: true,
  kind: true,
  type: { select: activityTypeSelect },
  status: true,
  priority: true,
  isTwoMinute: true,
  habitStacking: true,
  entryConditions: true,
  actualNotes: true,
  strategy: { select: { id: true, name: true } },
} satisfies Prisma.DailyActivitySelect;

export type TaskActivity = Prisma.DailyActivityGetPayload<{ select: typeof activitySelect }>;

export async function getTaskDay(userId: string, dateKey: string) {
  const date = new Date(dateKey);
  const start = new Date(date);
  start.setUTCDate(1);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const [day, previousDay, history] = await Promise.all([
    prisma.dailyPlan.findUnique({
      where: { userId_date: { userId, date } },
      select: {
        reflection: true,
        activities: { select: activitySelect, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      },
    }),
    dateKey === "0001-01-01" ? null : prisma.dailyPlan.findUnique({
      where: { userId_date: { userId, date: addUTCDays(date, -1) } },
      select: { reflection: true },
    }),
    prisma.dailyPlan.findMany({
      where: {
        userId,
        date: { gte: start, lt: end },
        OR: [{ activities: { some: {} } }, { reflection: { not: null } }],
      },
      orderBy: { date: "desc" },
      select: { date: true, _count: { select: { activities: true } } },
    }),
  ]);
  return {
    activities: day?.activities ?? [],
    reflection: day?.reflection ?? null,
    previousReflection: previousDay?.reflection ?? null,
    history: history.map((entry) => ({
      date: entry.date.toISOString().slice(0, 10),
      count: entry._count.activities,
    })),
  };
}

export async function getTaskDayPage(userId: string, dateKey: string, page: number, pageSize: number) {
  const where = { dailyPlan: { userId, date: new Date(dateKey) } };
  const readPage = (skip: number) => prisma.dailyActivity.findMany({
    where,
    select: { id: true, plan: true, status: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    skip,
    take: pageSize,
  });
  const [total, firstPage] = await Promise.all([prisma.dailyActivity.count({ where }), page === 0 ? readPage(0) : undefined]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.max(0, Math.min(totalPages - 1, page));
  const start = currentPage * pageSize;
  const activities = firstPage?.length === Math.min(total, pageSize)
    ? firstPage : total > 0 ? await readPage(start) : [];
  return { activities, currentPage, totalPages, start };
}

async function validatePlanFields(
  db: Prisma.TransactionClient,
  userId: string,
  input: Omit<CreateActivity, "date" | "requestId">,
  current?: { typeId: string | null; kind: TaskActivity["kind"]; strategyId: string | null },
) {
  let typeId = input.typeId;
  let implicitDefault = false;
  if (typeId === undefined) {
    const kind = input.kind ?? "GENERAL";
    if (current?.kind === kind) {
      typeId = current.typeId;
    } else {
      await ensureDefaultActivityTypes(db, userId);
      typeId = defaultActivityTypeId(userId, kind);
      implicitDefault = true;
    }
  }
  const type = typeId ? await db.dailyActivityType.findUnique({
    where: { id: typeId, userId },
    select: { kind: true, archivedAt: true },
  }) : null;
  if (typeId && (!type || (type.archivedAt && current?.typeId !== typeId))) {
    if (!implicitDefault) throw new ApiError(404, "Jenis kegiatan tidak ditemukan");
    typeId = null;
  }
  const explicitKind = input.typeId === undefined ? input.kind : undefined;
  const previousKind = current?.typeId === typeId ? current?.kind : undefined;
  const kind = type?.kind ?? explicitKind ?? previousKind ?? "GENERAL";
  const fields = {
    plan: input.plan,
    kind,
    typeId,
    priority: input.priority,
    isTwoMinute: input.isTwoMinute,
    habitStacking: input.habitStacking,
  };
  if (kind !== "TRADING") return fields;

  const strategyId = input.strategyId === undefined ? current?.strategyId : input.strategyId;
  if (strategyId && !await db.strategy.findUnique({ where: { id: strategyId, userId }, select: { id: true } })) {
    throw new ApiError(404, "Strategi tidak ditemukan");
  }
  return {
    ...fields,
    strategyId,
    entryConditions: input.entryConditions,
  };
}

async function findOrCreateDay(tx: Prisma.TransactionClient, userId: string, date: Date) {
  await tx.dailyPlan.createMany({ data: { userId, date }, skipDuplicates: true });
  return tx.dailyPlan.findUniqueOrThrow({
    where: { userId_date: { userId, date } },
    select: { id: true },
  });
}

export async function createActivity(userId: string, input: CreateActivity) {
  return prisma.$transaction(async (tx) => {
    const day = await findOrCreateDay(tx, userId, new Date(input.date));
    const key = { dailyPlanId: day.id, requestId: input.requestId };
    const requestScope = activityRequestScope(day.id);
    const select = { id: true };
    const original = { requestScope_requestId: { requestScope, requestId: input.requestId } };
    const legacy = { requestScope_requestId: { requestScope: day.id, requestId: input.requestId } };
    const existing = await tx.dailyActivity.findUnique({ where: original, select })
      ?? await tx.dailyActivity.findUnique({ where: legacy, select });
    if (existing) return { id: existing.id, created: false };

    const fields = await validatePlanFields(tx, userId, input);
    const { count } = await tx.dailyActivity.createMany({
      data: { ...key, requestScope, ...fields },
      skipDuplicates: true,
    });
    const activity = await tx.dailyActivity.findUnique({ where: original, select })
      ?? await tx.dailyActivity.findUnique({ where: legacy, select });
    if (!activity) throw new ApiError(409, "ID permintaan sudah digunakan pada tanggal ini.");
    return { id: activity.id, created: count === 1 };
  });
}

const requestActivitySelect = { id: true, dailyPlan: { select: { date: true } } } as const;
const activityRequestPrefix = "activity:";

function activityRequestScope(dayId: string) {
  return `${activityRequestPrefix}${dayId}`;
}

export async function createActivityFromReflection(userId: string, input: ReflectionActivity, tomorrow: string) {
  return prisma.$transaction(async (tx) => {
    const requestScope = `reflection:${userId}`;
    const requestId = input.requestId.toLowerCase();
    const key = { requestScope, requestId: `reflection:${requestId}` };
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${requestScope}:${requestId}`}, 0))`;
    const existing = await tx.dailyActivity.findUnique({
      where: { requestScope_requestId: key },
      select: requestActivitySelect,
    });
    if (existing) return { id: existing.id, date: existing.dailyPlan.date.toISOString().slice(0, 10), created: false };

    // Previous releases scoped retries by day and had no immutable reflection marker.
    // Reserve historical UUIDs within their owner, excluding tasks created by the new writer.
    const legacy = await tx.dailyActivity.findFirst({
      where: {
        requestId: { equals: requestId, mode: "insensitive" },
        NOT: { requestScope: { startsWith: activityRequestPrefix } },
        dailyPlan: { userId },
      },
      select: requestActivitySelect,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (legacy) {
      return { id: legacy.id, date: legacy.dailyPlan.date.toISOString().slice(0, 10), created: false };
    }
    const destination = await findOrCreateDay(tx, userId, new Date(tomorrow));
    const fields = await validatePlanFields(tx, userId, {
      plan: input.reflection,
      priority: "HIGH",
      isTwoMinute: true,
      habitStacking: "Refleksi perbaikan 1% hari sebelumnya",
    });
    const { id } = await tx.dailyActivity.create({
      data: { dailyPlanId: destination.id, ...key, ...fields },
      select: { id: true },
    });
    const day = await findOrCreateDay(tx, userId, new Date(input.date));
    await tx.dailyPlan.update({ where: { id: day.id }, data: { reflection: input.reflection } });
    return { id, date: tomorrow, created: true };
  });
}

export async function updateActivity(userId: string, id: string, input: UpdateActivity) {
  return prisma.$transaction(async (tx) => {
    const owner = { id, dailyPlan: { userId } };
    let where: Prisma.DailyActivityWhereInput = owner;
    let data: Prisma.DailyActivityUncheckedUpdateManyInput;
    if (input.section === "plan") {
      const current = await tx.dailyActivity.findUnique({
        where: owner,
        select: { typeId: true, kind: true, dailyPlanId: true, strategyId: true },
      });
      if (!current) throw new ApiError(404, "Kegiatan tidak ditemukan");
      data = await validatePlanFields(tx, userId, input, current);
      if (input.date) {
        const target = await findOrCreateDay(tx, userId, new Date(input.date));
        if (target.id !== current.dailyPlanId) {
          data.dailyPlanId = target.id;
          data.movedAt = new Date();
        }
      }
      where = { ...owner, ...current };
    } else if (input.section === "completion") {
      data = { status: input.completed ? "COMPLETED" : "PENDING" };
    } else {
      data = { status: input.status, actualNotes: input.actualNotes };
    }
    const { count } = await tx.dailyActivity.updateMany({
      where,
      data,
    });
    if (!count) {
      if (input.section === "plan" && await tx.dailyActivity.findUnique({ where: owner, select: { id: true } })) {
        throw new ApiError(409, "Jenis kegiatan sudah berubah. Muat ulang dan coba lagi.");
      }
      throw new ApiError(404, "Kegiatan tidak ditemukan");
    }
    return { id };
  });
}

export async function completePendingActivity(userId: string, id: string, dateKey: string, db: Prisma.TransactionClient) {
  const where = { id, dailyPlan: { userId, date: new Date(dateKey) } };
  const { count } = await db.dailyActivity.updateMany({
    where: { ...where, status: "PENDING" },
    data: { status: "COMPLETED" },
  });
  if (count) {
    await db.auditLog.create({
      data: { userId, action: "update", entity: "DailyActivity", entityId: id, after: { status: "COMPLETED" } },
    });
    return "completed";
  }
  const current = await db.dailyActivity.findUnique({ where, select: { status: true } });
  return current?.status === "COMPLETED" ? "already-completed" : "not-available";
}

export async function deleteActivity(userId: string, id: string) {
  const { count } = await prisma.dailyActivity.deleteMany({ where: { id, dailyPlan: { userId } } });
  if (!count) throw new ApiError(404, "Kegiatan tidak ditemukan");
}

export async function saveTaskReflection(userId: string, input: TaskReflection) {
  const date = new Date(input.date);
  if (input.reflection === null) {
    await prisma.dailyPlan.updateMany({ where: { userId, date }, data: { reflection: null } });
    return;
  }
  await prisma.$transaction(async (tx) => {
    const day = await findOrCreateDay(tx, userId, date);
    await tx.dailyPlan.update({
      where: { id: day.id },
      data: { reflection: input.reflection },
    });
  });
}
