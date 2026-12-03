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
  const selectedDay = new Date(selectedDate);
  const monthStart = new Date(selectedDay);
  monthStart.setUTCDate(1);
  const nextMonth = new Date(monthStart);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const [account, categories, days, completedDays, plannedYesterday, previousDay] = await Promise.all([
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
            type: { select: { id: true, name: true, color: true } },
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
      where: { userId: user.id, date: { lte: today }, activities: { some: { status: "COMPLETED" } } },
      orderBy: { date: "asc" },
      select: { date: true, _count: { select: { activities: { where: { status: "COMPLETED" } } } } },
    }),
    prisma.dailyActivity.count({ where: { dailyPlan: { userId: user.id, date: yesterday } } }),
    selectedDate === "0001-01-01" || selectedDay.getUTCDate() !== 1 ? null : prisma.dailyPlan.findUnique({
      where: { userId_date: { userId: user.id, date: addUTCDays(monthStart, -1) } },
      select: { date: true, reflection: true },
    }),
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
        categoryId: activity.type?.id ?? "",
        category: activity.type,
        priority: priorities[activity.priority],
        isTwoMinute: activity.isTwoMinute,
        stacking: activity.habitStacking ?? "",
        completed: activity.status === "COMPLETED",
      }))];
    })),
    reflectionsByDate: Object.fromEntries([...days, ...(previousDay ? [previousDay] : [])]
      .filter(({ reflection }) => reflection).map(({ date, reflection }) => [dateKey(date), reflection])),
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
