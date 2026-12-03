import { getAppOrigin } from "@/lib/app-origin";
import { calendarDate, zonedPeriod } from "@/lib/dates";
import { isTradeJournalComplete, journalCompletionSelect } from "@/lib/trade-journal-completion";
import { prisma } from "@/server/db";
import { dispatchNotification, isQuietHour, type TelegramButton } from "./notify-channels";
import { tradeIdsWithCheckedItem } from "./trades";

const slots = ["reminderMorning", "reminderNoon", "reminderNight"] as const;
const reminderKind = "telegram-reminder";

function slotWindow(now: Date, timezone: string) {
  const local = calendarDate(now, timezone).toISOString();
  const date = local.slice(0, 10);
  const times = new Set([local.slice(11, 16)]);
  for (let offset = 1; offset < 5; offset++) {
    const earlier = calendarDate(new Date(now.getTime() - offset * 60_000), timezone).toISOString();
    if (earlier.startsWith(date)) times.add(earlier.slice(11, 16));
  }
  return { date, hour: Number(local.slice(11, 13)), times };
}

async function incompleteJournals(db: typeof prisma, userId: string, start: Date, end: Date, now: Date, withinBudget: () => boolean) {
  let count = 0;
  let after = "";
  while (withinBudget()) {
    const trades = await db.trade.findMany({
      where: { userId, status: "CLOSED", exitAt: { gte: start, lt: end, lte: now }, id: { gt: after } },
      select: { id: true, journal: { select: journalCompletionSelect } },
      orderBy: { id: "asc" }, take: 200,
    });
    const checked = await tradeIdsWithCheckedItem(userId, trades.map(({ id }) => id), db);
    count += trades.filter(({ id, journal }) => !isTradeJournalComplete(journal, checked.has(id))).length;
    if (trades.length < 200) return count;
    after = trades[trades.length - 1]!.id;
  }
}

export async function runTelegramReminders(db: typeof prisma, after = "") {
  const deadline = performance.now() + 40_000;
  const withinBudget = () => performance.now() < deadline;
  const now = new Date();
  const result = { processed: 0, sent: 0, skipped: 0, failed: 0, incomplete: false };
  const origin = getAppOrigin();
  const windows = new Map<string, ReturnType<typeof slotWindow>>();
  const startingAfter = after;
  let wrapped = false;
  // ponytail: round-robin across ticks; index next-due timestamps if due volume outgrows catch-up.
  for (;;) {
    if (!withinBudget()) {
      result.incomplete = true;
      break;
    }
    const channels = await db.notificationChannel.findMany({
      where: { id: { gt: after, ...(wrapped && { lte: startingAfter }) }, isActive: true, reminderEnabled: true, telegramChatId: { not: null } },
      select: {
        id: true, userId: true, telegramChatId: true, quietStartHour: true, quietEndHour: true,
        reminderMorning: true, reminderNoon: true, reminderNight: true, user: { select: { timezone: true } },
      },
      orderBy: { id: "asc" }, take: 4,
    });
    if (!channels.length) {
      if (wrapped || !startingAfter) break;
      wrapped = true;
      after = "";
      continue;
    }
    after = channels[channels.length - 1]!.id;
    await Promise.all(channels.map(async (channel) => {
      result.processed++;
      try {
        const { userId, user: { timezone } } = channel;
        const window = windows.get(timezone) ?? slotWindow(now, timezone);
        windows.set(timezone, window);
        const due = slots.filter((slot) => window.times.has(channel[slot]) && !isQuietHour(channel, Number(channel[slot].slice(0, 2))));
        if (!due.length || isQuietHour(channel, window.hour)) { result.skipped++; return; }

        const { date } = window;
        const noticeId = (slot: typeof slots[number]) => `${reminderKind}:${userId}:${date}:${slot}`;
        const claimed = await db.notification.findMany({
          where: { userId, id: { in: due.map(noticeId) }, telegramClaimedAt: { not: null } },
          select: { id: true },
        });
        const pending = due.filter((slot) => !claimed.some(({ id }) => id === noticeId(slot)));
        if (!pending.length) { result.skipped++; return; }

        const { start, end } = zonedPeriod("DAILY", now, timezone);
        const [journals, tasks] = await Promise.all([
          incompleteJournals(db, userId, start, end, now, withinBudget),
          db.dailyActivity.count({ where: { status: "PENDING", dailyPlan: { userId, date: new Date(date) } } }),
        ]);
        if (journals === undefined || !withinBudget()) { result.incomplete = true; return; }
        if (!journals && !tasks) { result.skipped++; return; }

        const body: string[] = [];
        const buttons: TelegramButton[][] = [];
        if (journals) {
          body.push(`${journals} trade yang ditutup hari ini belum lengkap jurnalnya.`);
          if (origin?.protocol === "https:") buttons.push([{ text: "Buka Jurnal Trading", url: new URL("/journal?status=CLOSED", origin).href }]);
        }
        if (tasks) {
          body.push(`${tasks} tugas hari ini masih menunggu.`);
          if (origin?.protocol === "https:") buttons.push([{ text: "Buka Tugas Hari Ini", url: new URL(`/tasks?date=${date}`, origin).href }]);
        }
        for (const slot of pending) {
          if (!withinBudget()) { result.incomplete = true; return; }
          const time = channel[slot];
          const latest = slotWindow(new Date(), timezone);
          if (latest.date !== date || !latest.times.has(time) || isQuietHour(channel, latest.hour)) {
            result.skipped++;
            continue;
          }
          const id = noticeId(slot);
          await db.notification.createMany({
            data: { id, userId, kind: reminderKind, title: "Pengingat Jurnal & Tugas", readAt: now },
            skipDuplicates: true,
          });
          const delivery = await dispatchNotification(userId, id, timezone, {
            body: body.join("\n"), buttons,
            stillDue: (current, at) => {
              if (current.telegramChatId !== channel.telegramChatId || !current.reminderEnabled ||
                  current.timezone !== timezone || current[slot] !== time || isQuietHour(current, Number(time.slice(0, 2)))) return false;
              const latest = slotWindow(at, timezone);
              return latest.date === date && latest.times.has(time);
            },
          }, db);
          if (delivery.delivered) result.sent++;
          else if (delivery.suppressed) result.skipped++;
          else result.failed++;
        }
      } catch {
        result.failed++;
      }
    }));
    if (channels.length < 4 && (wrapped || !startingAfter)) break;
  }
  return { result, nextCursor: result.incomplete ? after : "" };
}
