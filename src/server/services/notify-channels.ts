import { createHash, createHmac, randomBytes } from "node:crypto";
import { Agent, fetch } from "undici";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { APP_NAME } from "@/lib/brand";
import { DEFAULT_TZ } from "@/lib/dates";

const LINK_LIFETIME_MS = 10 * 60 * 1000;
const DEFAULT_PREFERENCES = {
  quietStartHour: 22, quietEndHour: 7, isActive: true,
  reminderEnabled: false, reminderMorning: "08:00", reminderNoon: "12:00", reminderNight: "20:00",
};
const preferencesSelect = {
  quietStartHour: true, quietEndHour: true, isActive: true,
  reminderEnabled: true, reminderMorning: true, reminderNoon: true, reminderNight: true,
} as const;

type DeliveryChannel = Preferences & { telegramChatId: string | null; timezone: string };

export const TELEGRAM_MENU_START = "menu";

type Preferences = typeof DEFAULT_PREFERENCES;
type DispatchResult = {
  delivered: boolean;
  suppressed: "quiet-hours" | "inactive" | "not-configured" | "duplicate" | "schedule-changed" | null;
};

export interface ChannelConfig extends Preferences {
  telegramAvailable: boolean;
  telegramConnected: boolean;
  telegramChatId: string | null;
  timezone: string;
}

export function telegramConfigured() {
  return Boolean(botToken());
}

function botToken() {
  return process.env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
}

export function telegramWebhookSecret() {
  const token = botToken();
  return token ? createHmac("sha256", token).update("horizon-journal:telegram-webhook:v1").digest("hex") : undefined;
}

export async function channelConfig(userId: string): Promise<ChannelConfig> {
  const account = await prisma.user.findUnique({
    where: { id: userId },
    select: { timezone: true, notificationChannel: { select: { telegramChatId: true, ...preferencesSelect } } },
  });
  const channel = account?.notificationChannel ?? { ...DEFAULT_PREFERENCES, telegramChatId: null };
  return {
    ...channel,
    telegramAvailable: telegramConfigured(),
    telegramConnected: Boolean(channel.telegramChatId),
    timezone: account?.timezone ?? DEFAULT_TZ,
  };
}

export type ReminderSchedule = Pick<Preferences, "reminderMorning" | "reminderNoon" | "reminderNight">;

export async function updateChannel(userId: string, data: Partial<Preferences>, expectedSchedule?: ReminderSchedule) {
  if (expectedSchedule) {
    const { count } = await prisma.notificationChannel.updateMany({ where: { userId, ...expectedSchedule }, data });
    if (!count) {
      const matchesDefaults = (Object.keys(expectedSchedule) as (keyof ReminderSchedule)[])
        .every((key) => expectedSchedule[key] === DEFAULT_PREFERENCES[key]);
      if (!matchesDefaults || !(await prisma.notificationChannel.createMany({ data: { userId, ...data }, skipDuplicates: true })).count) {
        const optOut = { ...(data.isActive === false && { isActive: false }),
          ...(data.reminderEnabled === false && { reminderEnabled: false }) };
        if (Object.keys(optOut).length) {
          await prisma.notificationChannel.upsert({ where: { userId }, create: { userId, ...optOut }, update: optOut });
          return { ...await channelConfig(userId), scheduleConflict: true };
        }
        throw new ApiError(409, "Jadwal pengingat telah berubah. Muat ulang halaman sebelum menyimpan jadwal.");
      }
    }
  } else {
    await prisma.notificationChannel.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  }
  return channelConfig(userId);
}

const telegramTransport = globalThis as typeof globalThis & { horizonTelegramAgent?: Agent };

type TelegramResponse = { ok: true; result: unknown } | { ok: false; status: number; description: string };

async function telegramRequest(token: string, method: "getMe" | "sendMessage" | "answerCallbackQuery" | "editMessageText", data?: object): Promise<TelegramResponse | null> {
  const started = performance.now();
  let outcome: string | number = "network-error";
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data ?? {}),
      signal: AbortSignal.timeout(method === "answerCallbackQuery" ? 4000 : 8000),
      redirect: "error",
      dispatcher: telegramTransport.horizonTelegramAgent ??= new Agent({
        connect: { family: 4 }, keepAliveTimeout: 60_000, keepAliveMaxTimeout: 300_000,
      }),
    });
    outcome = response.status;
    const body = await response.json().catch((error: unknown) => {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }) as { ok?: boolean; result?: unknown; description?: unknown } | null;
    if (response.ok && body?.ok === true) {
      outcome = "ok";
      return { ok: true, result: body.result };
    }
    if (response.ok) outcome = "rejected";
    return { ok: false, status: response.status, description: body?.ok === false && typeof body.description === "string" ? body.description : "" };
  } catch (error) {
    outcome = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network-error";
    return null;
  } finally {
    if (process.env.NODE_ENV === "production") {
      console.info("[telegram:api]", { method, outcome, durationMs: Math.round(performance.now() - started) });
    }
  }
}

export type TelegramButton = { text: string } & ({ callback_data: string } | { url: string });

export function telegramTextPayload(chatId: string, text: string, buttons?: TelegramButton[][]) {
  return {
    chat_id: chatId, text, ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    link_preview_options: { is_disabled: true },
  };
}

function textDelivery(response: TelegramResponse | null) {
  if (response?.ok && response.result) return "sent";
  return response?.ok === false && response.status >= 400 && response.status < 500 ? "failed" : "unknown";
}

export async function deliverTelegramText(chatId: string, text: string, buttons?: TelegramButton[][]) {
  const token = botToken();
  return token ? textDelivery(await telegramRequest(token, "sendMessage", telegramTextPayload(chatId, text, buttons))) : "failed";
}

export async function sendTelegramText(chatId: string, text: string, buttons?: TelegramButton[][]) {
  return await deliverTelegramText(chatId, text, buttons) === "sent";
}

export async function editTelegramText(chatId: string, messageId: number, text: string, buttons: TelegramButton[][]) {
  const token = botToken();
  if (!token) return "failed";
  const response = await telegramRequest(token, "editMessageText", {
    ...telegramTextPayload(chatId, text, buttons), message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
  if (response?.ok === false && response.status === 400) {
    if (/^Bad Request: message is not modified\b/i.test(response.description)) return "sent";
    if (/^Bad Request: (message to edit not found|message can't be edited)$/i.test(response.description)) return "uneditable";
  }
  return textDelivery(response);
}

export async function answerTelegramCallback(id: string, text?: string, alert = false) {
  const token = botToken();
  const response = token ? await telegramRequest(token, "answerCallbackQuery", { callback_query_id: id, text, show_alert: alert }) : null;
  return response?.ok === true && response.result === true;
}

export function telegramCallbackSignature(value: string) {
  const token = botToken();
  if (!token) return null;
  return createHmac("sha256", token).update("horizon-journal:telegram-callback:v1:").update(value)
    .digest().subarray(0, 12);
}

function hashLinkCode(code: string, chatId: string) {
  return createHash("sha256").update(`${code}:${chatId}`).digest("hex");
}

const botUrlLifetimeMs = 5 * 60 * 1000;
let botUrlLookup: { key: string; url: Promise<string>; expiresAt: number } | undefined;

export async function telegramBotUrl() {
  const token = botToken();
  if (!token) {
    botUrlLookup = undefined;
    throw new ApiError(503, "Bot Telegram belum dikonfigurasi.");
  }
  const key = createHash("sha256").update(token).digest("hex");
  if (botUrlLookup?.key === key && Date.now() < botUrlLookup.expiresAt) return botUrlLookup.url;

  const url = telegramRequest(token, "getMe").then((response) => {
    const bot = response?.ok ? response.result as { username?: unknown } | null : null;
    if (typeof bot?.username !== "string" || !/^[A-Za-z0-9_]+$/.test(bot.username)) {
      throw new ApiError(503, "Bot Telegram sedang tidak dapat dihubungi.");
    }
    return `https://t.me/${bot.username}`;
  }).catch((error) => {
    if (botUrlLookup?.url === url) botUrlLookup = undefined;
    throw error;
  });
  botUrlLookup = { key, url, expiresAt: Date.now() + botUrlLifetimeMs };
  return url;
}

export async function createTelegramLink(userId: string, chatId: string) {
  const botUrl = await telegramBotUrl();
  const code = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + LINK_LIFETIME_MS);
  const pending = { telegramLinkCodeHash: hashLinkCode(code, chatId), telegramLinkExpiresAt: expiresAt };
  await prisma.notificationChannel.upsert({
    where: { userId },
    create: { userId, ...pending },
    update: pending,
  });
  return { url: `${botUrl}?start=${code}`, expiresAt: expiresAt.toISOString() };
}

export async function pairTelegramChat(chatId: string, code: string) {
  const telegramLinkCodeHash = hashLinkCode(code, chatId);
  const clearLink = { telegramLinkCodeHash: null, telegramLinkExpiresAt: null };
  try {
    await prisma.notificationChannel.updateMany({
      where: { telegramLinkCodeHash, telegramLinkExpiresAt: { gt: new Date() } },
      data: { telegramChatId: chatId, ...clearLink },
    });
  } catch (error) {
    // Refused links cannot be replayed after the existing owner frees the chat.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    await prisma.notificationChannel.updateMany({ where: { telegramLinkCodeHash }, data: clearLink });
  }
}

export function isQuietHour({ quietStartHour: start, quietEndHour: end }: Pick<Preferences, "quietStartHour" | "quietEndHour">, hour: number) {
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

function pauseReason(channel: Pick<Preferences, "isActive" | "quietStartHour" | "quietEndHour">, timezone: string) {
  if (!channel.isActive) return "inactive";
  const at = new Date();
  let hour: number;
  try {
    hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: timezone }).format(at));
  } catch {
    hour = at.getUTCHours();
  }
  return isQuietHour(channel, hour) ? "quiet-hours" : null;
}

type ReminderDelivery = {
  stillDue: (channel: DeliveryChannel, now: Date) => boolean;
  body: string;
  buttons: TelegramButton[][];
};

export async function dispatchNotification(
  userId: string,
  notificationId: string,
  userTimezone = DEFAULT_TZ,
  reminder?: ReminderDelivery,
  db = prisma,
): Promise<DispatchResult> {
  const token = botToken();
  if (!token) return { delivered: false, suppressed: "not-configured" };
  const [notice, destination] = await Promise.all([
    db.notification.findUnique({
      where: { id: notificationId, userId },
      select: { title: true, body: true, severity: true },
    }),
    db.notificationChannel.findUnique({
      where: { userId },
      select: { telegramChatId: true, quietStartHour: true, quietEndHour: true, isActive: true },
    }),
  ]);
  if (!notice) return { delivered: false, suppressed: "not-configured" };
  const chatId = destination?.telegramChatId;
  if (!destination || !chatId) return { delivered: false, suppressed: "not-configured" };
  const paused = pauseReason(destination, userTimezone);
  if (paused) return { delivered: false, suppressed: paused };

  // Commit the claim before calling Telegram. A timeout can mean the message was delivered.
  const claim = { id: notificationId, userId, telegramClaimedAt: new Date() };
  const { count } = await db.notification.updateMany({
    where: { id: notificationId, userId, telegramClaimedAt: null }, data: { telegramClaimedAt: claim.telegramClaimedAt },
  });
  if (!count) return { delivered: false, suppressed: "duplicate" };

  let delivery: "pending" | "attempted" | "released" = "pending";
  try {
    return await db.$transaction(async (tx): Promise<DispatchResult> => {
      // Keep the chat bound to this account throughout dispatch.
      const [channel] = await tx.$queryRaw<DeliveryChannel[]>`
        SELECT c."telegramChatId", c."quietStartHour", c."quietEndHour", c."isActive",
               c."reminderEnabled", c."reminderMorning", c."reminderNoon", c."reminderNight", u."timezone"
        FROM "NotificationChannel" c JOIN "User" u ON u."id" = c."userId"
        WHERE c."userId" = ${userId} FOR SHARE OF c
      `;
      if (channel?.telegramChatId !== chatId) return { delivered: false, suppressed: "not-configured" };
      const paused = pauseReason(channel, reminder ? channel.timezone : userTimezone);
      if (paused) return { delivered: false, suppressed: paused };
      if (reminder && !reminder.stillDue(channel, new Date())) return { delivered: false, suppressed: "schedule-changed" };

      const icon = notice.severity === "CRITICAL" ? "🚨" : notice.severity === "WARNING" ? "⚠️" : "ℹ️";
      const body = reminder?.body ?? notice.body;
      // A timed-out transaction callback can resume after its caller has released the claim.
      if (delivery !== "pending") return { delivered: false, suppressed: "duplicate" };
      delivery = "attempted";
      const delivered = await sendTelegramText(chatId, `${icon} ${notice.title}${body ? `\n${body}` : ""}\n\n— ${APP_NAME}`, reminder?.buttons);
      return { delivered, suppressed: null };
    }, { timeout: 12000 });
  } finally {
    if (delivery === "pending") {
      delivery = "released";
      if (reminder) await db.notification.updateMany({ where: claim, data: { telegramClaimedAt: null } });
    }
  }
}
