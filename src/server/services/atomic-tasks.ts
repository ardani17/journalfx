import { addUTCDays, calendarDate, startOfUTCDay } from "@/lib/dates";
import { prisma } from "@/server/db";
import type { CurrentUser } from "@/server/auth";
import { listActivityTypes } from "./task-types";

const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const priorities = { HIGH: "Tinggi", MEDIUM: "Sedang", LOW: "Rendah" };

export async function getAtomicTasks(user: CurrentUser, requestedDate?: string) {
  const today = startOfUTCDay(calendarDate(new Date(), user.timezone));
  const yesterday = addUTCDays(today, -1);
  const selectedDate = requestedDate ?? dateKey(today);
  const monthStart = new Date(selectedDate);
  monthStart.setUTCDate(1);
  const nextMonth = new Date(monthStart);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const [account, categories, days, completedDays, plannedYesterday] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { taskIdentity: true } }),
    listActivityTypes(user.id),
    prisma.dailyPlan.findMany({
      where: { userId: user.id, date: { gte: monthStart, lt: nextMonth } },
      select: {
        date: true,
        reflection: true,
        activities: {
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: {
            id: true,
            plan: true,
            typeId: true,
            kind: true,
            actualNotes: true,
            priority: true,
            isTwoMinute: true,
            habitStacking: true,
            status: true,
            createdAt: true,
            movedAt: true,
          },
        },
      },
    }),
    prisma.dailyPlan.findMany({
      where: { userId: user.id, activities: { some: { status: "COMPLETED" } } },
      orderBy: { date: "asc" },
      select: { date: true, _count: { select: { activities: { where: { status: "COMPLETED" } } } } },
    }),
    prisma.dailyActivity.count({ where: { dailyPlan: { userId: user.id, date: yesterday } } }),
  ]);
  const completedDates = new Set(completedDays.map(({ date }) => dateKey(date)));
  const doneToday = completedDates.has(dateKey(today));
  let currentStreak = 0;
  for (let date = doneToday ? today : yesterday; completedDates.has(dateKey(date)); date = addUTCDays(date, -1)) {
    currentStreak++;
  }
  let bestStreak = 0;
  let span = 0;
  let previousDate: Date | undefined;
  let totalCompletedAllTime = 0;
  for (const { date, _count } of completedDays) {
    totalCompletedAllTime += _count.activities;
    span = previousDate && dateKey(addUTCDays(previousDate, 1)) === dateKey(date) ? span + 1 : 1;
    bestStreak = Math.max(bestStreak, span);
    previousDate = date;
  }

  return {
    accountId: user.id,
    timezone: user.timezone,
    selectedDate,
    identityStatement: account.taskIdentity ?? "",
    categories: categories.map(({ id, name, color, kind }) => ({ id, name, color, kind })),
    tasksByDate: Object.fromEntries(days.map(({ date, activities }) => {
      activities.sort((a, b) => (b.movedAt ?? b.createdAt).getTime() - (a.movedAt ?? a.createdAt).getTime());
      return [dateKey(date), activities.map((activity) => ({
        id: activity.id,
        title: activity.plan,
        categoryId: activity.typeId ?? "",
        hasDetails: activity.kind === "TRADING" || activity.status === "NOT_COMPLETED" || Boolean(activity.actualNotes),
        priority: priorities[activity.priority],
        isTwoMinute: activity.isTwoMinute,
        stacking: activity.habitStacking ?? "",
        completed: activity.status === "COMPLETED",
      }))];
    })),
    reflectionsByDate: Object.fromEntries(days.filter(({ reflection }) => reflection).map(({ date, reflection }) => [dateKey(date), reflection])),
    stats: {
      totalCompletedAllTime,
      currentStreak,
      bestStreak,
      showNeverMissWarning: plannedYesterday > 0 && !completedDates.has(dateKey(yesterday)) && !doneToday,
    },
  };
}

export async function saveTaskIdentity(userId: string, identity: string) {
  await prisma.user.update({ where: { id: userId }, data: { taskIdentity: identity } });
}
