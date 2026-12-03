import { timingSafeEqual } from "node:crypto";
import { fail, ok } from "@/lib/api";
import { runTelegramReminders } from "@/server/services/telegram-reminders";
import { telegramConfigured } from "@/server/services/notify-channels";
import { createPrismaClient } from "../../../../../../prisma/client";

const reminderDb = createPrismaClient(undefined, 5_000);
// ponytail: this cursor and guard live in the single Compose process; DB claims dedupe across processes.
let running = false;
let cursor = "";

export async function POST(req: Request) {
  const configured = process.env.TELEGRAM_REMINDER_SECRET?.trim();
  if (!configured || configured.length < 32) return fail(503, "Scheduler belum dikonfigurasi.");
  const expected = Buffer.from(configured);
  const provided = Buffer.from(req.headers.get("x-telegram-reminder-secret") ?? "");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return fail(401, "Scheduler tidak terautentikasi.");
  }
  if (!telegramConfigured()) return fail(503, "Bot Telegram belum dikonfigurasi.");
  if (running) return fail(409, "Pemeriksaan pengingat masih berjalan.");
  running = true;
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  try {
    const { result, nextCursor } = await runTelegramReminders(reminderDb, cursor);
    cursor = nextCursor;
    console.info("[telegram:reminders]", { ...result, durationMs: durationMs() });
    return ok(result);
  } catch {
    console.error("[telegram:reminders] tick failed", { durationMs: durationMs() });
    return fail(500, "Pemeriksaan pengingat gagal.");
  } finally {
    running = false;
  }
}
