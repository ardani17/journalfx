import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { z } from "zod";
import { getAppOrigin } from "@/lib/app-origin";
import { telegramWebhookSecret } from "@/server/services/notify-channels";
import { handleTelegramMenuCallback, handleTelegramMessage } from "@/server/services/telegram-menu";
import { fail, ok } from "@/lib/api";

const telegramId = z.number().int().positive().max(2 ** 52 - 1);
const privateChat = z.object({ id: telegramId, type: z.literal("private") });
const messageSchema = z.object({
  message: z.object({
    chat: privateChat,
    text: z.string(),
  }),
});
const callbackSchema = z.object({
  callback_query: z.object({
    id: z.string().min(1).max(128),
    from: z.object({ id: telegramId }),
    message: z.object({ chat: privateChat, message_id: telegramId }),
    data: z.string().max(64),
  }),
});

export async function POST(req: Request) {
  const started = performance.now();
  const expected = telegramWebhookSecret();
  const received = req.headers.get("x-telegram-bot-api-secret-token");
  if (!expected || !received || received.length !== expected.length) return fail(401, "Webhook tidak terautentikasi");
  const provided = Buffer.from(received);
  if (provided.length !== expected.length || !timingSafeEqual(provided, Buffer.from(expected))) {
    return fail(401, "Webhook tidak terautentikasi");
  }
  let kind = "ignored";
  let status = 200;
  try {
    const body = await req.json().catch(() => null);
    if (body?.check === "inline-menu") {
      kind = "probe";
      return ok({ inlineMenu: true });
    }

    const callback = callbackSchema.safeParse(body);
    if (callback.success) {
      const { from, message, id, data } = callback.data.callback_query;
      if (from.id === message.chat.id) {
        kind = "callback";
        await handleTelegramMenuCallback(String(from.id), id, data, message.message_id, after);
      }
    } else {
      const parsed = messageSchema.safeParse(body);
      if (parsed.success) {
        const { chat, text } = parsed.data.message;
        kind = "message";
        const origin = getAppOrigin();
        // The local poller forwards updates but does not execute webhook response methods.
        const directReply = origin?.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
        const reply = await handleTelegramMessage(String(chat.id), text, directReply);
        if (reply) return Response.json(reply);
      }
    }
    return ok({ received: true });
  } catch {
    status = 500;
    return fail(status, "Terjadi kesalahan internal");
  } finally {
    if (process.env.NODE_ENV === "production") {
      console.info("[telegram:webhook]", { kind, status, durationMs: Math.round(performance.now() - started) });
    }
  }
}
