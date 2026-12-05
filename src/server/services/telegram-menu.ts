import { timingSafeEqual } from "node:crypto";
import { getAppOrigin } from "@/lib/app-origin";
import { fmtCalendarDateID, zonedPeriod } from "@/lib/dates";
import { fmtNum, fmtUSDdelta } from "@/lib/money";
import { localDateKey, reviewPeriodLabel } from "@/lib/review-period";
import { prisma } from "@/server/db";
import type { Prisma } from "@/generated/prisma/client";
import { ledgerPeriodTotals } from "./ledger";
import {
  answerTelegramCallback, deliverTelegramText, editTelegramText, pairTelegramChat, sendTelegramText, TELEGRAM_MENU_START,
  telegramCallbackSignature, telegramTextPayload, type TelegramButton,
} from "./notify-channels";
import { completePendingActivity, getTaskDayPage } from "./tasks";

type Destination = { chatId: string; userId: string; timezone: string };
type CallbackAction = "w" | "t" | "d";

const buttonLifetimeSeconds = 15 * 60;
const tasksPerMessage = 8;
const pairingInstructions = "Masukkan Chat ID di Pengaturan → Notifikasi Telegram, lalu pilih Hubungkan Telegram.";
const connectMessage = "Hubungkan Telegram dari Pengaturan → Notifikasi Telegram di Horizon Journal.";
const retryMessage = "Permintaan gagal diproses. Coba lagi sebentar.";
const unavailableMessage = "Tombol sudah kedaluwarsa atau tidak tersedia.";
const mainMenuButton = { text: "Menu Utama", callback_data: "horizon:menu" };
const signedCallbackPattern = /^([wtd])\.([a-z0-9-]{0,36})\.([a-z0-9]{1,7})\.([A-Za-z0-9_-]{16})$/;
// ponytail: order same-message edits in this process; use a shared queue if deployed across replicas.
const pendingRenders = new Map<string, Promise<void>>();

async function timeDb<T>(stage: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  let ok = false;
  try {
    const result = await run();
    ok = true;
    return result;
  } finally {
    if (process.env.NODE_ENV === "production") {
      console.info("[telegram:db]", { stage, ok, durationMs: Math.round(performance.now() - started) });
    }
  }
}

async function linkedDestination(chatId: string): Promise<Destination | null> {
  const config = await timeDb("db.linkedDestination", () => prisma.notificationChannel.findUnique({
    where: { telegramChatId: chatId },
    select: { userId: true, user: { select: { timezone: true } } },
  }));
  return config && { chatId, userId: config.userId, timezone: config.user.timezone };
}

async function lockLinkedDestination(tx: Prisma.TransactionClient, { userId, chatId }: Destination) {
  const [connected] = await tx.$queryRaw<{ userId: string }[]>`
    SELECT "userId" FROM "NotificationChannel"
    WHERE "telegramChatId" = ${chatId} AND "userId" = ${userId} FOR SHARE
  `;
  return Boolean(connected);
}

function signCallback(destination: Destination, payload: string) {
  return telegramCallbackSignature(`${destination.userId}:${destination.chatId}:${payload}`);
}

function callbackButton(destination: Destination, action: CallbackAction, resource: string, text: string): TelegramButton {
  const expiry = (Math.floor(Date.now() / 1000) + buttonLifetimeSeconds).toString(36);
  const payload = `${action}.${resource}.${expiry}`;
  const signature = signCallback(destination, payload);
  if (!signature) throw new Error("Bot Telegram belum dikonfigurasi.");
  return { text, callback_data: `${payload}.${signature.toString("base64url")}` };
}

function readCallback(destination: Destination, value: string) {
  const match = signedCallbackPattern.exec(value);
  if (!match) return null;
  const action = match[1] as CallbackAction;
  const resource = match[2]!;
  const expires = match[3]!;
  const signature = match[4]!;
  const expected = signCallback(destination, `${action}.${resource}.${expires}`);
  if (!expected || !timingSafeEqual(expected, Buffer.from(signature, "base64url"))) return null;
  return { action, resource, expiresAt: Number.parseInt(expires, 36) * 1000 };
}

function appLink(text: string, path: string): TelegramButton[] {
  const origin = getAppOrigin();
  return origin?.protocol === "https:" ? [{ text, url: new URL(path, origin).href }] : [];
}

function requireDelivery(delivered: boolean) {
  if (!delivered) throw new Error("Pengiriman balasan Telegram gagal.");
}

async function whileLinked<T>(destination: Destination, send: () => Promise<T>) {
  let active = true;
  try {
    // Keep the destination linked for the duration of the private Bot API request.
    return await timeDb("db.replyOwnership", () => prisma.$transaction(async (tx) => {
      const deadline = performance.now() + 3_000;
      if (await lockLinkedDestination(tx, destination) && active) {
        // Leave the 8-second Bot API timeout inside the transaction budget.
        if (performance.now() >= deadline) throw new Error("Verifikasi kepemilikan chat Telegram terlalu lama.");
        return send();
      }
    }, { timeout: 12_000 }));
  } finally {
    active = false;
  }
}

async function showText(chatId: string, text: string, buttons: TelegramButton[][], messageId?: number, owner?: Destination) {
  if (messageId !== undefined) {
    const edit = () => editTelegramText(chatId, messageId, text, buttons);
    const result = owner ? await whileLinked(owner, edit) : await edit();
    if (result !== "uneditable") return result;
  }
  const send = () => deliverTelegramText(chatId, text, buttons);
  const result = owner ? await whileLinked(owner, send) : await send();
  if (messageId === undefined && result !== undefined) requireDelivery(result === "sent");
  return result;
}

async function showMenu(chatId: string, messageId?: number) {
  return showText(chatId, "Pilih menu Horizon Journal.", [
    [{ text: "Ringkasan Trading", callback_data: "horizon:ringkasan" }],
    [{ text: "Tugas Hari Ini", callback_data: "horizon:tugas" }],
  ], messageId);
}

function telegramChatIdPayload(chatId: string) {
  return telegramTextPayload(chatId, `Chat ID Telegram Anda: ${chatId}\n\n${pairingInstructions}`, [[mainMenuButton]]);
}

async function showWelcome(chatId: string, pairingAttempt: boolean, messageId?: number) {
  const intro = pairingAttempt
    ? "Tautan penyambungan tidak berlaku. Buat tautan baru dari Pengaturan."
    : "Selamat datang di Horizon Journal. Hubungkan akun untuk melihat ringkasan trading mingguan dan menyelesaikan tugas harian dari Telegram.";
  const buttons = [
    [{ text: "Lihat Chat ID", callback_data: "horizon:id" }],
    appLink("Buka Pengaturan", "/settings"),
  ].filter((row) => row.length);
  return showText(chatId, `${intro}\n\nTekan Lihat Chat ID. ${pairingInstructions}`, buttons, messageId);
}

async function showSummary(destination: Destination, now: Date, messageId?: number) {
  const window = zonedPeriod("WEEKLY", now, destination.timezone);
  const summary = await timeDb("db.weeklyTotals", () => ledgerPeriodTotals(destination.userId, window));
  const period = reviewPeriodLabel(window, destination.timezone);
  const result = summary.tradesCount || !summary.realizedPnl.isZero()
    ? `P&L terealisasi ${fmtUSDdelta(summary.realizedPnl)}\nJumlah transaksi ${fmtNum(summary.tradesCount, 0)}`
    : "Belum ada transaksi yang terealisasi minggu ini.";
  const buttons = [appLink("Buka Dasbor", "/dashboard"), [mainMenuButton]].filter((row) => row.length);
  return showText(destination.chatId, `Ringkasan Trading\n${period}\n\n${result}`, buttons, messageId, destination);
}

const taskStatus = { PENDING: "Menunggu", COMPLETED: "Selesai", NOT_COMPLETED: "Tidak selesai" } as const;

async function showTasks(destination: Destination, now: Date, page = 0, messageId?: number) {
  const date = localDateKey(now, destination.timezone);
  const { activities: tasks, currentPage, totalPages, start } = await timeDb(
    "db.taskPage", () => getTaskDayPage(destination.userId, date, page, tasksPerMessage),
  );
  const rows = tasks.map((task, index) => `${start + index + 1}. ${task.plan.replace(/\s+/g, " ").slice(0, 170)} · ${taskStatus[task.status]}`);
  const buttons: TelegramButton[][] = [];
  for (const [index, task] of tasks.entries()) {
    if (task.status === "PENDING") {
      buttons.push([callbackButton(destination, "d", task.id, `Tandai selesai · ${start + index + 1}`)]);
    }
  }
  const pagination: TelegramButton[] = [];
  if (currentPage > 0) pagination.push(callbackButton(destination, "t", (currentPage - 1).toString(36), "Sebelumnya"));
  if (currentPage + 1 < totalPages) pagination.push(callbackButton(destination, "t", (currentPage + 1).toString(36), "Berikutnya"));
  if (pagination.length) buttons.push(pagination);
  const open = appLink("Buka Tugas di Web", `/tasks?date=${date}`);
  if (open.length) buttons.push(open);
  buttons.push([mainMenuButton]);

  const header = `Tugas Hari Ini\n${fmtCalendarDateID(date)}${totalPages > 1 ? ` · Halaman ${currentPage + 1}/${totalPages}` : ""}`;
  return showText(destination.chatId, `${header}\n\n${rows.length ? rows.join("\n") : "Belum ada tugas hari ini."}`, buttons, messageId, destination);
}

async function showScreen(chatId: string, command: string, pairingAttempt = false, messageId?: number) {
  if (command === "id") {
    return showText(chatId, telegramChatIdPayload(chatId).text, [[mainMenuButton]], messageId);
  }
  const destination = await linkedDestination(chatId);
  if (!destination) return showWelcome(chatId, pairingAttempt, messageId);
  if (command === "ringkasan") return showSummary(destination, new Date(), messageId);
  if (command === "tugas") return showTasks(destination, new Date(), 0, messageId);
  return showMenu(chatId, messageId);
}

export async function handleTelegramMessage(chatId: string, text: string, directReply: boolean) {
  const match = /^\/(start|id|menu|ringkasan|tugas)(?:@[a-z0-9_]+)?(?:\s+(\S+))?$/i.exec(text.trim());
  const command = match?.[1]?.toLowerCase();
  const payload = match?.[2];
  if (!command || (payload && command !== "start")) return;
  if (command === "id" && directReply) return { method: "sendMessage", ...telegramChatIdPayload(chatId) };
  if (payload && /^[A-Za-z0-9_-]{43}$/.test(payload)) {
    await timeDb("db.pair", () => pairTelegramChat(chatId, payload));
  }

  try {
    await showScreen(chatId, command, Boolean(payload && payload !== TELEGRAM_MENU_START));
  } catch {
    // A recipient may have blocked the bot. Acknowledge the update even if the fallback cannot be delivered.
    await sendTelegramText(chatId, retryMessage);
  }
}

export async function handleTelegramMenuCallback(
  chatId: string, id: string, data: string, messageId: number,
  deferAck: (task: () => Promise<void>) => void,
) {
  const now = new Date();
  const command = /^horizon:(id|menu|ringkasan|tugas)$/.exec(data)?.[1];
  const key = `${chatId}:${messageId}`;
  const previous = pendingRenders.get(key);
  const turn = command || signedCallbackPattern.test(data) ? Promise.withResolvers<void>() : undefined;
  if (turn) {
    const tail = previous ? previous.then(() => turn.promise) : turn.promise;
    pendingRenders.set(key, tail);
    void tail.then(() => { if (pendingRenders.get(key) === tail) pendingRenders.delete(key); });
  }

  const feedback = async (text: string, owner?: Destination) => {
    const send = () => sendTelegramText(chatId, text);
    if (owner) await whileLinked(owner, send);
    else await send();
  };
  const answer = async (text: string, alert = false, owner?: Destination) => {
    if (!await answerTelegramCallback(id, text, alert)) await feedback(text, owner);
  };
  const answerAndShow = async (
    render: () => Promise<Awaited<ReturnType<typeof showText>>>, text?: string, failure = retryMessage, owner?: Destination,
  ) => {
    const acknowledgement = answerTelegramCallback(id, text);
    if (previous) await previous;
    const result = await render().catch(() => "failed" as const);
    turn?.resolve();
    deferAck(async () => {
      const acknowledged = await acknowledgement;
      if (result === "unknown" && text && !acknowledged) await feedback(text, owner);
    });
    if (result === "failed") await feedback(failure, owner);
  };

  try {
    if (command) {
      await answerAndShow(() => showScreen(chatId, command, false, messageId));
      return;
    }

    const destination = await linkedDestination(chatId);
    if (!destination) {
      turn?.resolve();
      await answer(connectMessage, true);
      return;
    }
    const callback = readCallback(destination, data);
    if (!callback) {
      turn?.resolve();
      await answer(unavailableMessage, true);
      return;
    }
    if (callback.expiresAt <= now.getTime()) {
      await answerAndShow(() => showMenu(chatId, messageId), "Tombol sudah kedaluwarsa. Pilih lagi dari menu.");
      return;
    }
    if (callback.action !== "d") {
      await answerAndShow(() => callback.action === "w"
        ? showSummary(destination, now, messageId)
        : showTasks(destination, now, Number.parseInt(callback.resource, 36) || 0, messageId));
      return;
    }

    const date = localDateKey(now, destination.timezone);
    const outcome = await timeDb("db.completeTask", () => prisma.$transaction(async (tx) => {
      return await lockLinkedDestination(tx, destination)
        ? completePendingActivity(destination.userId, callback.resource, date, tx) : "not-available";
    }));
    const label = outcome === "completed" ? "Tugas ditandai selesai."
      : outcome === "already-completed" ? "Tugas sudah selesai." : unavailableMessage;
    if (outcome === "completed") {
      await answerAndShow(() => showTasks(destination, now, 0, messageId), label, `${label}\nDaftar tugas gagal dimuat. Buka kembali Tugas Hari Ini.`, destination);
    } else {
      turn?.resolve();
      await answer(label, outcome === "not-available", outcome === "already-completed" ? destination : undefined);
    }
  } catch {
    turn?.resolve();
    await answer(retryMessage, true);
  } finally {
    turn?.resolve();
  }
}
