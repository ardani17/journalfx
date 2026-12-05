import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { requireUser } from "@/server/auth";
import { channelConfig, dispatchNotification, telegramWebhookSecret, updateChannel } from "@/server/services/notify-channels";
import { localDateKey } from "@/lib/review-period";
import { fmtUSDdelta } from "@/lib/money";
import { weeklySummary } from "@/server/services/ledger";
import { getTaskDayPage } from "@/server/services/tasks";
import { DELETE as disconnect, GET as getBot, POST as createLink } from "@/app/api/notifications/channels/telegram-link/route";
import { POST as testDelivery, PUT as updatePreferences } from "@/app/api/notifications/channels/route";
import { POST as webhook } from "@/app/api/integrations/telegram/webhook/route";
import { POST as reminders } from "@/app/api/internal/telegram/reminders/route";
import { runTelegramReminders as scanReminders } from "@/server/services/telegram-reminders";
import { createPrismaClient } from "../../prisma/client";

const runTelegramReminders = async () => (await scanReminders(prisma)).result;

vi.mock("@/server/auth", () => ({ requireUser: vi.fn() }));
const transport = vi.hoisted(() => ({ fetch: vi.fn<(input: string, init: RequestInit) => Promise<Response>>() }));
vi.mock("undici", async (load) => ({ ...await load<typeof import("undici")>(), fetch: transport.fetch }));
vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), after: () => {} }));

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("Telegram linking and outbound delivery", () => {
  const userIds: string[] = [];
  const messages: {
    chat_id: string;
    message_id?: number;
    text: string;
    reply_markup?: { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };
  }[] = [];
  const callbackAnswers: { callback_query_id: string; text?: string; show_alert: boolean }[] = [];

  beforeAll(() => {
    if (existsSync(".env")) process.loadEnvFile(".env");
  });

  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "qa-bot-token");
    vi.stubEnv("APP_ORIGIN", "https://journal.example.test");
    messages.length = 0;
    callbackAnswers.length = 0;
    transport.fetch.mockImplementation(async (input, init) => {
      if (input.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "Horizon_QA_bot" } });
      if (input.endsWith("/answerCallbackQuery")) {
        callbackAnswers.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, result: true });
      }
      if (!/\/(sendMessage|editMessageText)$/.test(input)) throw new Error("Unexpected mock request");
      messages.push(JSON.parse(String(init.body)));
      if (messages.at(-1)?.text.includes("Timeout QA")) throw new Error("Simulated network timeout");
      return Response.json({ ok: true, result: { message_id: messages.length } });
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    transport.fetch.mockReset();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  async function createUser() {
    const id = randomUUID();
    const user = await prisma.user.create({
      data: { name: "QA Telegram", email: `${id}@example.test`, googleSubject: id, timezone: "UTC" },
    });
    userIds.push(user.id);
    return user;
  }

  async function startCommand(user: Awaited<ReturnType<typeof createUser>>, chatId: number) {
    vi.mocked(requireUser).mockResolvedValueOnce(user);
    const response = await createLink(new Request("https://example.test/api/notifications/channels/telegram-link", {
      method: "POST",
      body: JSON.stringify({ chatId: String(chatId) }),
    }));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.ok).toBe(true);
    const url = new URL((await response.json()).data.url);
    expect(url.origin + url.pathname).toBe("https://t.me/Horizon_QA_bot");
    const code = url.searchParams.get("start");
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    return `/start ${code}`;
  }

  function update(chat: number, text: string, type = "private", header = telegramWebhookSecret()!) {
    return webhook(new Request("https://example.test/api/integrations/telegram/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": header },
      body: JSON.stringify({ update_id: 123, message: { chat: { id: chat, type }, text } }),
    }));
  }

  function click(chat: number, id: string, data: string, type = "private", sender = chat) {
    return webhook(new Request("https://journal.example.test/api/integrations/telegram/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret()! },
      body: JSON.stringify({
        callback_query: { id, from: { id: sender }, data, message: { message_id: 42, chat: { id: chat, type } } },
      }),
    }));
  }

  it("rejects stale schedules without discarding an explicit opt-out", async () => {
    const user = await createUser();
    const put = (data: object) => {
      vi.mocked(requireUser).mockResolvedValueOnce(user);
      return updatePreferences(new Request("https://example.test/api/notifications/channels", {
        method: "PUT", body: JSON.stringify(data),
      }));
    };
    const expectedSchedule = { reminderMorning: "08:00", reminderNoon: "12:00", reminderNight: "20:00" };
    expect((await put({ quietStartHour: null })).status).toBe(400);
    expect((await put({ quietEndHour: false })).status).toBe(400);
    expect((await put({ ...expectedSchedule, reminderNoon: "12:30", reminderEnabled: true, expectedSchedule })).status).toBe(200);
    const stale = { ...expectedSchedule, reminderMorning: "07:30", expectedSchedule };
    expect((await put(stale)).status).toBe(409);
    const response = await put({ ...stale, reminderEnabled: false });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ reminderEnabled: false, reminderNoon: "12:30", scheduleConflict: true });
    expect(await channelConfig(user.id)).toMatchObject({ reminderEnabled: false, reminderMorning: "08:00", reminderNoon: "12:30" });
  });

  it("binds only private authenticated Start updates and permits one owner for each chat", async () => {
    const [alice, bob] = await Promise.all([createUser(), createUser()]);
    const chat = randomInt(100_000_000, 2_147_483_646);
    await updateChannel(alice.id, { isActive: false, quietStartHour: 21, quietEndHour: 8 });
    const firstStart = await startCommand(alice, chat);
    const secondStart = await startCommand(bob, chat);
    expect((await update(chat, firstStart, "private", "incorrect-secret")).status).toBe(401);
    expect((await update(chat, firstStart, "group")).ok).toBe(true);
    expect((await update(chat + 1, firstStart)).ok).toBe(true);
    expect((await channelConfig(alice.id)).telegramConnected).toBe(false);

    const responses = await Promise.all([
      update(chat, firstStart),
      update(chat, firstStart),
      update(chat, secondStart),
    ]);
    expect(responses.every((response) => response.ok)).toBe(true);
    const winner = await prisma.notificationChannel.findUniqueOrThrow({ where: { telegramChatId: String(chat) } });
    const [loser, loserCommand, winnerCommand] = winner.userId === alice.id
      ? [bob, secondStart, firstStart]
      : [alice, firstStart, secondStart];
    expect((await channelConfig(loser.id)).telegramConnected).toBe(false);
    await update(chat + 1, winnerCommand);
    expect(await prisma.notificationChannel.findUnique({ where: { telegramChatId: String(chat + 1) } })).toBeNull();
    await update(chat + 1, loserCommand);
    expect((await channelConfig(loser.id)).telegramChatId).toBeNull();
    await update(chat + 1, await startCommand(loser, chat + 1));
    expect(await prisma.notificationChannel.count({ where: { userId: { in: [alice.id, bob.id] }, telegramChatId: { not: null } } })).toBe(2);
    expect(await channelConfig(alice.id)).toMatchObject({
      telegramConnected: true, isActive: false, quietStartHour: 21, quietEndHour: 8,
    });

    const staleCommand = await startCommand(bob, chat + 2);
    const nextCommand = await startCommand(bob, chat + 2);
    await update(chat + 2, staleCommand);
    await prisma.notificationChannel.update({ where: { userId: bob.id }, data: { telegramLinkExpiresAt: new Date(0) } });
    await update(chat + 2, nextCommand);
    expect(await prisma.notificationChannel.findUnique({ where: { telegramChatId: String(chat + 2) } })).toBeNull();

    vi.mocked(requireUser).mockResolvedValueOnce(alice);
    const response = await updatePreferences(new Request("https://example.test/api/notifications/channels", {
      method: "PUT",
      body: JSON.stringify({ telegramBotToken: "manual", telegramChatId: "1" }),
    }));
    expect(response.status).toBe(400);
  });

  it("revokes the owner's chat and pending links without reviving a rejected pairing", async () => {
    const [alice, bob] = await Promise.all([createUser(), createUser()]);
    const chat = randomInt(100_000_000, 2_147_483_644);
    await update(chat, await startCommand(alice, chat));
    const rejected = await startCommand(bob, chat);
    await update(chat, rejected);
    const pending = await startCommand(alice, chat + 1);
    vi.mocked(requireUser).mockResolvedValueOnce(alice);
    expect((await disconnect()).ok).toBe(true);
    await update(chat, rejected);
    await update(chat + 1, pending);
    expect((await channelConfig(alice.id)).telegramChatId).toBeNull();
    expect((await channelConfig(bob.id)).telegramChatId).toBeNull();
    await update(chat, "/tugas");
    expect(messages.at(-1)?.text).toContain("Hubungkan Telegram");
  });

  it("returns a private chat's ID, requires it in pairing, and derives webhook auth from the bot token", async () => {
    const user = await createUser();
    const chat = 2 ** 40 + randomInt(100_000_000);
    vi.mocked(requireUser).mockResolvedValueOnce(user);
    expect(await (await getBot()).json()).toEqual({ ok: true, data: { url: "https://t.me/Horizon_QA_bot?start=menu" } });
    vi.mocked(requireUser).mockResolvedValueOnce(user);
    const invalid = await createLink(new Request("https://example.test/api/notifications/channels/telegram-link", {
      method: "POST", body: JSON.stringify({ chatId: "@username" }),
    }));
    expect(invalid.status).toBe(400);
    expect(telegramWebhookSecret()).toMatch(/^[a-f0-9]{64}$/);
    await update(chat, "/id", "group");
    expect(messages).toHaveLength(0);
    expect(await (await update(chat, "/id")).json()).toMatchObject({
      method: "sendMessage", chat_id: String(chat), text: expect.stringContaining(String(chat)),
      reply_markup: { inline_keyboard: [[{ text: "Menu Utama" }]] },
    });
    expect(messages).toHaveLength(0);
    expect((await channelConfig(user.id)).telegramChatId).toBeNull();
    await update(chat, await startCommand(user, chat));
    expect((await channelConfig(user.id)).telegramChatId).toBe(String(chat));
  });

  it("lets private chats discover and navigate the inline menu in local development", async () => {
    vi.stubEnv("APP_ORIGIN", "http://localhost:3000");
    const probe = () => new Request("http://localhost:3000/api/integrations/telegram/webhook", {
      method: "POST",
      body: JSON.stringify({ check: "inline-menu" }),
      headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret()! },
    });
    const unauthorizedProbe = probe();
    unauthorizedProbe.headers.delete("x-telegram-bot-api-secret-token");
    expect((await webhook(unauthorizedProbe)).status).toBe(401);
    expect(await (await webhook(probe())).json()).toMatchObject({ data: { inlineMenu: true } });

    const user = await createUser();
    const chat = randomInt(100_000_000, 2_147_483_646);

    for (const origin of ["https://localhost:3000", "http://localhost:3000"]) {
      vi.stubEnv("APP_ORIGIN", origin);
      expect(await (await update(chat, "/id")).json()).toMatchObject({ data: { received: true } });
      expect(messages.at(-1)?.text).toContain(String(chat));
    }
    await update(chat, "/start");
    const welcome = messages.at(-1)!;
    expect(welcome.text).toContain("Selamat datang di Horizon Journal");
    expect(welcome.text).toContain("Hubungkan Telegram");
    const welcomeButtons = welcome.reply_markup!.inline_keyboard.flat();
    expect(welcomeButtons.map(({ text }) => text)).toEqual(["Lihat Chat ID"]);
    const chatIdButton = welcomeButtons[0]!.callback_data!;
    await update(chat, "/start menu");
    expect(messages.at(-1)?.text).toContain("Selamat datang di Horizon Journal");
    const messagesBeforeClick = messages.length;
    await click(chat, "other-sender", chatIdButton, "private", chat + 1);
    expect(messages).toHaveLength(messagesBeforeClick);
    await click(chat, "chat-id", chatIdButton);
    expect(messages.at(-1)?.text).toContain(String(chat));
    expect(callbackAnswers.at(-1)).toMatchObject({ callback_query_id: "chat-id", show_alert: false });

    const start = await startCommand(user, chat);
    await update(chat, start);
    await update(chat, "/start menu");
    const menu = messages.at(-1)!.reply_markup!.inline_keyboard.flat();
    expect(menu.map(({ text }) => text)).toEqual(["Ringkasan Trading", "Tugas Hari Ini"]);

    await click(chat, "summary", menu[0]!.callback_data!);
    expect(messages.at(-1)?.text).toContain("Ringkasan Trading");
    const summaryButtons = messages.at(-1)!.reply_markup!.inline_keyboard.flat();
    expect(summaryButtons.map(({ text }) => text)).toEqual(["Menu Utama"]);
    await click(chat, "back", summaryButtons[0]!.callback_data!);
    expect(messages.at(-1)?.text).toContain("Pilih menu Horizon Journal");

    await click(chat, "tasks", menu[1]!.callback_data!);
    expect(messages.at(-1)?.text).toContain("Tugas Hari Ini");
    expect(messages.at(-1)?.reply_markup?.inline_keyboard.flat().map(({ text }) => text)).toEqual(["Menu Utama"]);
  });

  it("sends to the owner once, honors settings, and holds the claim after a timeout", async () => {
    const [alice, bob] = await Promise.all([createUser(), createUser()]);
    const chat = randomInt(100_000_000, 2_147_483_646);
    await update(chat, await startCommand(alice, chat));
    await update(chat + 1, await startCommand(bob, chat + 1));
    messages.length = 0;
    await updateChannel(alice.id, { quietStartHour: 0, quietEndHour: 0 });
    await updateChannel(bob.id, { quietStartHour: 0, quietEndHour: 0 });

    const newNotice = (title: string) => prisma.notification.create({ data: { userId: alice.id, kind: "journal", title } });
    const first = await newNotice("Alice notification");
    await dispatchNotification(bob.id, first.id);
    const results = await Promise.all(Array.from({ length: 5 }, () => dispatchNotification(alice.id, first.id)));
    expect(results.filter((result) => result.delivered)).toHaveLength(1);
    expect(results.filter((result) => result.suppressed === "duplicate")).toHaveLength(4);
    const later = await newNotice("Alice follow-up");
    await dispatchNotification(alice.id, later.id);
    expect((await dispatchNotification(alice.id, first.id)).suppressed).toBe("duplicate");
    expect(messages.map((message) => message.chat_id)).toEqual([String(chat), String(chat)]);

    vi.mocked(requireUser).mockResolvedValueOnce(bob);
    expect((await (await testDelivery()).json()).data.delivered).toBe(true);
    expect(messages.map((message) => message.chat_id)).toEqual([String(chat), String(chat), String(chat + 1)]);

    const suppressed = await newNotice("Suppressed QA");
    const hour = new Date().getUTCHours();
    await updateChannel(alice.id, { isActive: false });
    expect((await dispatchNotification(alice.id, suppressed.id, "UTC")).suppressed).toBe("inactive");
    await updateChannel(alice.id, { isActive: true, quietStartHour: hour, quietEndHour: (hour + 1) % 24 });
    expect((await dispatchNotification(alice.id, suppressed.id, "UTC")).suppressed).toBe("quiet-hours");
    expect(messages).toHaveLength(3);

    await updateChannel(alice.id, { quietStartHour: 0, quietEndHour: 0 });
    const timeout = await newNotice("Timeout QA");
    expect(await dispatchNotification(alice.id, timeout.id)).toEqual({ delivered: false, suppressed: null });
    expect((await dispatchNotification(alice.id, timeout.id)).suppressed).toBe("duplicate");
    expect(messages).toHaveLength(4);
  });

  it("checks only actionable work at each local reminder slot and sends at most once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const [alice, bob] = await Promise.all([createUser(), createUser()]);
      const chat = randomInt(100_000_000, 2_147_483_646);
      await prisma.user.update({ where: { id: alice.id }, data: { timezone: "Asia/Jakarta" } });
      await prisma.notificationChannel.createMany({ data: [
        { userId: alice.id, telegramChatId: String(chat), reminderEnabled: true, reminderNoon: "12:34" },
        { userId: bob.id, telegramChatId: String(chat + 1), reminderEnabled: true },
      ] });
      const plan = await prisma.dailyPlan.create({ data: { userId: alice.id, date: new Date("2026-12-03") } });
      const task = await prisma.dailyActivity.create({ data: {
        dailyPlanId: plan.id, requestId: randomUUID(), requestScope: `qa:${alice.id}`, plan: "Private task", kind: "GENERAL",
      } });
      await prisma.dailyPlan.create({ data: {
        userId: bob.id, date: new Date("2026-12-02"), activities: { create: {
          requestId: randomUUID(), requestScope: `qa:${bob.id}`, plan: "Other account task", kind: "GENERAL",
        } },
      } });
      const project = await prisma.project.create({ data: { userId: alice.id, name: "QA", initialCapital: 200 } });
      const account = await prisma.tradingAccount.create({ data: { userId: alice.id, projectId: project.id, name: "QA" } });
      const instrument = await prisma.instrument.create({ data: { ownerId: alice.id, symbol: "QAUSD", name: "QA", category: "forex" } });
      const base = { userId: alice.id, accountId: account.id, instrumentId: instrument.id, direction: "LONG", status: "CLOSED", lot: 1, entryPrice: 1, entryAt: new Date("2026-12-02T16:00:00Z") } as const;
      const trade = await prisma.trade.create({ data: { ...base, exitAt: new Date("2026-12-02T17:00:00Z") } });
      await prisma.trade.createMany({ data: [
        { ...base, exitAt: new Date("2026-12-02T16:59:59.999Z") },
        { ...base, exitAt: new Date("2026-12-03T14:00:00Z") },
        { ...base, status: "PARTIAL", exitAt: new Date("2026-12-02T18:00:00Z") },
      ] });

      vi.setSystemTime(new Date("2026-12-03T01:04:00Z"));
      // Simulate a prior process exiting after recording the slot but before claiming it.
      await prisma.notification.create({ data: {
        id: `telegram-reminder:${alice.id}:2026-12-03:reminderMorning`,
        userId: alice.id, kind: "telegram-reminder", title: "Pengingat Jurnal & Tugas",
        body: "Stale count", readAt: new Date(),
      } });
      await Promise.all([runTelegramReminders(), runTelegramReminders()]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ chat_id: String(chat), text: expect.stringMatching(/1 trade[^\n]+\n1 tugas/) });
      expect(messages[0]?.text).not.toContain(task.plan);
      expect(messages[0]?.reply_markup?.inline_keyboard.flat().map(({ url }) => url)).toEqual([
        "https://journal.example.test/journal?status=CLOSED", "https://journal.example.test/tasks?date=2026-12-03",
      ]);
      expect(await prisma.notification.count({ where: { userId: alice.id, readAt: { not: null }, telegramClaimedAt: { not: null } } })).toBe(1);
      await updateChannel(alice.id, { reminderMorning: "08:06" });
      vi.setSystemTime(new Date("2026-12-03T01:06:00Z"));
      await runTelegramReminders();
      expect(messages).toHaveLength(1);

      await prisma.dailyActivity.update({ where: { id: task.id }, data: { status: "COMPLETED" } });
      await prisma.tradeJournal.create({ data: { tradeId: trade.id, lessons: "Done", postChecklist: { checked: true } } });
      vi.setSystemTime(new Date("2026-12-03T05:33:00Z"));
      await runTelegramReminders();
      expect(messages).toHaveLength(1);
      vi.setSystemTime(new Date("2026-12-03T05:34:00Z"));
      await runTelegramReminders();
      expect(messages).toHaveLength(1);
      await prisma.dailyActivity.update({ where: { id: task.id }, data: { status: "PENDING" } });
      await runTelegramReminders();
      expect(messages).toHaveLength(2);
      expect(messages[1]?.text).not.toContain("trade");

      vi.setSystemTime(new Date("2026-12-03T13:00:00Z"));
      await updateChannel(alice.id, { quietStartHour: 20, quietEndHour: 7 });
      await runTelegramReminders();
      expect(messages).toHaveLength(2);
      await updateChannel(alice.id, { quietStartHour: 22 });
      await runTelegramReminders();
      expect(messages).toHaveLength(3);

      vi.setSystemTime(new Date("2026-12-04T01:06:00Z"));
      await prisma.dailyPlan.update({ where: { id: plan.id }, data: { date: new Date("2026-12-04") } });
      const intercept = vi.spyOn(prisma.notification, "createMany").mockImplementationOnce((args) =>
        prisma.$transaction(async (tx) => {
          await tx.notificationChannel.update({ where: { userId: alice.id }, data: { reminderEnabled: false } });
          return tx.notification.createMany(args);
        }) as ReturnType<typeof prisma.notification.createMany>,
      );
      try {
        await runTelegramReminders();
      } finally {
        intercept.mockRestore();
      }
      expect(messages).toHaveLength(3);
      await updateChannel(alice.id, { reminderEnabled: true });
      const unavailable = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("DB transaction unavailable"));
      try {
        expect(await runTelegramReminders()).toMatchObject({ sent: 0, failed: 1 });
      } finally {
        unavailable.mockRestore();
      }
      expect(messages).toHaveLength(3);
      await runTelegramReminders();
      expect(messages).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a timed-out slot when the local clock repeats", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const user = await createUser();
      const chatId = String(randomInt(100_000_000, 2_147_483_646));
      await prisma.user.update({ where: { id: user.id }, data: { timezone: "America/New_York" } });
      await prisma.notificationChannel.create({ data: {
        userId: user.id, telegramChatId: chatId, reminderEnabled: false,
        reminderMorning: "01:30", quietStartHour: 0, quietEndHour: 0,
      } });
      await prisma.dailyPlan.create({ data: {
        userId: user.id, date: new Date("2026-11-01"), activities: { create: {
          requestId: randomUUID(), requestScope: `qa:${user.id}`, plan: "Private task", kind: "GENERAL",
        } },
      } });
      vi.setSystemTime(new Date("2026-11-01T05:30:00Z"));
      await runTelegramReminders();
      expect(messages).toHaveLength(0);
      await updateChannel(user.id, { reminderEnabled: true });
      transport.fetch.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
      expect(await runTelegramReminders()).toMatchObject({ failed: 1, sent: 0 });
      vi.setSystemTime(new Date("2026-11-01T06:30:00Z"));
      expect(await runTelegramReminders()).toMatchObject({ failed: 0, sent: 0 });
      expect(transport.fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wraps the scheduler scan after a partial tick and uses a bounded database client", async () => {
    const users = await Promise.all([createUser(), createUser()]);
    const [first, last] = users.map(({ id }) => `qa-cursor-${id}`).sort() as [string, string];
    await prisma.notificationChannel.createMany({ data: users.map(({ id }, index) => ({
      id: `qa-cursor-${id}`, userId: id, telegramChatId: String(randomInt(3_000_000_000, 4_000_000_000) + index),
      reminderEnabled: true,
    })) });
    const db = createPrismaClient(undefined, 5_000);
    try {
      expect(await db.$queryRaw`SHOW statement_timeout`).toEqual([{ statement_timeout: "5s" }]);
      const scans = vi.spyOn(db.notificationChannel, "findMany");
      try {
        await scanReminders(db, first);
        expect(scans.mock.calls.slice(0, 3).map(([query]) => query?.where?.id)).toEqual([
          { gt: first }, { gt: last }, { gt: "", lte: first },
        ]);
      } finally {
        scans.mockRestore();
      }
    } finally {
      await db.$disconnect();
      await prisma.notificationChannel.deleteMany({ where: { id: { in: [first, last] } } });
    }
  });

  it("rejects unauthenticated scheduler requests without dispatching", async () => {
    const request = (secret?: string) => new Request("http://127.0.0.1:3000/api/internal/telegram/reminders", {
      method: "POST", headers: secret ? { "x-telegram-reminder-secret": secret } : {},
    });
    vi.stubEnv("TELEGRAM_REMINDER_SECRET", "");
    expect((await reminders(request())).status).toBe(503);
    const secret = "scheduler-test-secret-for-isolated-test-only";
    vi.stubEnv("TELEGRAM_REMINDER_SECRET", secret);
    expect((await reminders(request())).status).toBe(401);
    expect((await reminders(request("x".repeat(secret.length)))).status).toBe(401);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    expect((await reminders(request(secret))).status).toBe(503);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "qa-bot-token");
    const first = reminders(request(secret));
    expect((await reminders(request(secret))).status).toBe(409);
    expect((await first).status).toBe(200);
    expect((await reminders(request(secret))).status).toBe(200);
    expect(messages).toHaveLength(0);
  });

  it("gives welcome retry guidance without duplicating an edit with unknown delivery", async () => {
    const chat = randomInt(100_000_000, 2_147_483_646);
    transport.fetch.mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }));
    expect((await update(chat, "/start")).ok).toBe(true);
    expect(messages.at(-1)?.text).toBe("Permintaan gagal diproses. Coba lagi sebentar.");

    transport.fetch
      .mockResolvedValueOnce(Response.json({ ok: true, result: true }))
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }));
    expect((await click(chat, "chat-id", "horizon:id")).ok).toBe(true);
    expect(messages.filter(({ text }) => text.startsWith("Permintaan gagal diproses"))).toHaveLength(1);
  });

  it("acknowledges an update when its recipient has blocked the bot", async () => {
    const chat = randomInt(100_000_000, 2_147_483_646);
    const blocked = () => Response.json({ ok: false }, { status: 403 });
    transport.fetch.mockResolvedValueOnce(blocked()).mockResolvedValueOnce(blocked());
    expect((await update(chat, "/start")).ok).toBe(true);
    expect((await update(chat + 1, "/start")).ok).toBe(true);
    expect(messages.at(-1)).toMatchObject({ chat_id: String(chat + 1), text: expect.stringContaining("Selamat datang") });
  });

  it("uses the linked owner's local summary and makes task callbacks private, expiring, and idempotent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const now = new Date("2026-11-15T18:00:00.000Z");
      vi.setSystemTime(now);
      const [alice, bob] = await Promise.all([createUser(), createUser()]);
      await prisma.user.update({ where: { id: alice.id }, data: { timezone: "Asia/Jakarta" } });
      const chat = randomInt(100_000_000, 2_147_483_644);
      await update(chat, await startCommand(alice, chat));
      const firstMenu = messages.at(-1)!.reply_markup!.inline_keyboard.flat();
      expect(firstMenu.map(({ text }) => text)).toEqual(["Ringkasan Trading", "Tugas Hari Ini"]);
      await update(chat + 1, await startCommand(bob, chat + 1));
      await updateChannel(alice.id, { isActive: false, quietStartHour: 0, quietEndHour: 23 });
      const project = await prisma.project.create({ data: { userId: alice.id, name: "Telegram QA", initialCapital: 200 } });
      const account = await prisma.tradingAccount.create({ data: { userId: alice.id, projectId: project.id, name: "QA" } });
      await prisma.accountTransaction.create({
        data: { userId: alice.id, accountId: account.id, type: "REALIZED_PNL", amount: 42, occurredAt: now },
      });

      const getTask = async (userId: string, timezone: string, plan: string) => {
        const row = await prisma.dailyPlan.create({
          data: {
            userId, date: new Date(localDateKey(now, timezone)),
            activities: { create: { requestScope: `telegram-test:${userId}`, requestId: randomUUID(), plan, kind: "GENERAL", actualNotes: "Catatan tetap ada" } },
          }, include: { activities: true },
        });
        return row.activities[0]!;
      };
      const aliceTask = await getTask(alice.id, "Asia/Jakarta", "Agenda privat Alice");
      const bobTask = await getTask(bob.id, "UTC", "Agenda privat Bob");
      const date = localDateKey(now, "Asia/Jakarta");
      const laterTask = await prisma.dailyActivity.create({ data: {
        dailyPlanId: aliceTask.dailyPlanId, requestScope: aliceTask.requestScope, requestId: randomUUID(),
        plan: "Agenda berikutnya", kind: "GENERAL", createdAt: new Date(aliceTask.createdAt.getTime() + 1),
      } });
      expect(await getTaskDayPage(bob.id, date, 0, 1)).toEqual({ activities: [], currentPage: 0, totalPages: 1, start: 0 });
      expect(await getTaskDayPage(alice.id, date, 0, 1)).toMatchObject({ activities: [{ id: aliceTask.id }], currentPage: 0, totalPages: 2, start: 0 });
      expect(await getTaskDayPage(alice.id, date, 9, 1)).toMatchObject({ activities: [{ id: laterTask.id }], currentPage: 1, totalPages: 2, start: 1 });
      const pageRead = vi.spyOn(prisma.dailyActivity, "findMany").mockResolvedValueOnce([]);
      try {
        expect(await getTaskDayPage(alice.id, date, 0, 1)).toMatchObject({ activities: [{ id: aliceTask.id }], totalPages: 2 });
        expect(pageRead).toHaveBeenCalledTimes(2);
      } finally {
        pageRead.mockRestore();
      }

      await update(chat, "/ringkasan");
      const expected = await weeklySummary(alice.id, now);
      expect(messages.at(-1)).toMatchObject({
        chat_id: String(chat), text: expect.stringContaining(fmtUSDdelta(expected.realizedPnl)),
        reply_markup: { inline_keyboard: [[{ url: "https://journal.example.test/dashboard" }], [{ text: "Menu Utama" }]] },
      });
      await update(chat + 1, "/ringkasan");
      expect(messages.at(-1)?.text).toContain("Belum ada transaksi");
      await update(chat + 2, "/tugas");
      expect(messages.at(-1)?.text).toContain("Hubungkan Telegram");
      const received = messages.length;
      await update(chat, "/tugas", "group");
      expect(messages).toHaveLength(received);

      await update(chat, "/tugas");
      const agenda = messages.at(-1)!;
      expect(agenda.text).toContain("16 Nov 2026");
      expect(agenda.text).toContain("Agenda privat Alice");
      expect(agenda.text).not.toContain("Agenda privat Bob");
      const done = agenda.reply_markup?.inline_keyboard.flat().find((button) => button.text.includes("Tandai selesai"))?.callback_data;
      expect(done).toBeDefined();
      expect(Buffer.byteLength(done!)).toBeLessThanOrEqual(64);
      await click(chat, "sender", done!, "private", chat + 1);
      await click(chat, "group", done!, "group");
      await click(chat + 1, "foreign", done!);
      expect(callbackAnswers).toMatchObject([{ callback_query_id: "foreign", show_alert: true }]);
      expect(await prisma.dailyActivity.findUnique({ where: { id: aliceTask.id } })).toMatchObject({ status: "PENDING" });

      await Promise.all([click(chat, "first", done!), click(chat, "repeat", done!)]);
      expect(callbackAnswers.filter(({ text }) => text === "Tugas ditandai selesai.")).toHaveLength(1);
      expect(callbackAnswers.filter(({ text }) => text === "Tugas sudah selesai.")).toHaveLength(1);
      expect(await prisma.dailyActivity.findUnique({ where: { id: aliceTask.id } }))
        .toMatchObject({ status: "COMPLETED", actualNotes: "Catatan tetap ada" });
      expect(await prisma.auditLog.findMany({ where: { userId: alice.id, entity: "DailyActivity", entityId: aliceTask.id } }))
        .toMatchObject([{ action: "update", after: { status: "COMPLETED" } }]);
      expect(await prisma.dailyActivity.findUnique({ where: { id: bobTask.id } })).toMatchObject({ status: "PENDING" });
      expect(messages.at(-1)?.text).toContain("Agenda privat Alice · Selesai");

      vi.setSystemTime(now.getTime() + 16 * 60_000);
      await click(chat, "expired", done!);
      expect(callbackAnswers.at(-1)).toMatchObject({ callback_query_id: "expired", text: expect.stringContaining("kedaluwarsa"), show_alert: false });
      expect(messages.at(-1)?.reply_markup?.inline_keyboard.flat().map(({ text }) => text))
        .toEqual(["Ringkasan Trading", "Tugas Hari Ini"]);
      await click(chat, "tasks-from-old-menu", firstMenu[1]!.callback_data!);
      expect(messages.at(-1)?.text).toContain("Agenda privat Alice · Selesai");
    } finally {
      vi.useRealTimers();
    }
  });
});
