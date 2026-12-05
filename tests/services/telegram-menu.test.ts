import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as webhook } from "@/app/api/integrations/telegram/webhook/route";
import { zonedPeriod } from "@/lib/dates";
import { fmtUSDdelta } from "@/lib/money";
import { weeklySummary } from "@/server/services/ledger";
import { telegramBotUrl, telegramCallbackSignature, telegramWebhookSecret } from "@/server/services/notify-channels";

const transport = vi.hoisted(() => ({ fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>() }));
const deferred = vi.hoisted(() => vi.fn<(task: () => Promise<void>) => void>());
vi.mock("undici", async (load) => ({ ...await load<typeof import("undici")>(), fetch: transport.fetch }));
vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), after: deferred }));

const db = vi.hoisted(() => ({
  notificationChannel: { findUnique: vi.fn() },
  accountTransaction: { findMany: vi.fn() },
  user: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));
const tasks = vi.hoisted(() => ({ completePendingActivity: vi.fn(), getTaskDayPage: vi.fn() }));
vi.mock("@/server/db", () => ({ prisma: db }));
vi.mock("@/server/services/tasks", () => tasks);
vi.mock("@/server/audit", () => ({ audit: vi.fn() }));

const now = new Date("2026-11-15T18:00:00.000Z");
const timezone = "Asia/Jakarta";
const userId = "owner";
const ack = () => Response.json({ ok: true, result: true });

function click(data: string, messageId = 42) {
  return webhook(new Request("https://example.test/api/integrations/telegram/webhook", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret()! },
    body: JSON.stringify({ callback_query: { id: "click", from: { id: 123 }, message: { message_id: messageId, chat: { id: 123, type: "private" } }, data } }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  db.notificationChannel.findUnique.mockResolvedValue({ userId, user: { timezone } });
  db.$queryRaw.mockResolvedValue([{ userId }]);
  db.$transaction.mockImplementation((run) => run(db));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("sends fresh weekly totals before the ACK finishes without scanning opening balance", async () => {
  const window = zonedPeriod("WEEKLY", now, timezone);
  db.accountTransaction.findMany.mockImplementation(async ({ where }) => {
    if (where.id) return [{ id: "prior", type: "REALIZED_PNL" }];
    if (!where.occurredAt.gte) return [{ type: "DEPOSIT", amount: 100, currency: "USD", reversalOfId: null }];
    return [
      { type: "REALIZED_PNL", amount: 4000, currency: "USC", sourceTradeId: "trade" },
      { type: "REALIZED_PNL", amount: 5, currency: "USD", sourceTradeId: "trade" },
      { type: "FEE", amount: -2, currency: "USD" },
      { type: "REVERSAL", amount: -3, currency: "USD", reversalOfId: "prior" },
    ];
  });
  const pendingAck = Promise.withResolvers<Response>();
  const sent = vi.fn();
  transport.fetch.mockImplementation(async (url, init) => {
    if (url.endsWith("/answerCallbackQuery")) return pendingAck.promise;
    expect(url).toMatch(/\/editMessageText$/);
    expect(JSON.parse(String(init.body)).message_id).toBe(42);
    sent(JSON.parse(String(init.body)).text);
    return ack();
  });

  try {
    expect((await click("horizon:ringkasan")).ok).toBe(true);
    expect(sent).toHaveBeenCalledOnce();
    expect(deferred).toHaveBeenCalledOnce();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.accountTransaction.findMany.mock.calls.map(([query]) => query.where)).toEqual([
      { userId, occurredAt: { gte: window.start, lt: window.end } }, { id: { in: ["prior"] } },
    ]);
  } finally {
    pendingAck.resolve(ack());
    await deferred.mock.calls[0]?.[0]();
  }

  db.user.findUnique.mockResolvedValue({ timezone });
  const expected = await weeklySummary(userId, now);
  expect([expected.tradesCount, expected.realizedPnl.toString(), expected.returnPct?.toString()]).toEqual([1, "40", "40"]);
  expect(sent).toHaveBeenCalledWith(expect.stringContaining(`P&L terealisasi ${fmtUSDdelta(expected.realizedPnl)}\nJumlah transaksi 1`));
});

it("keeps same-message edits in callback order without delaying ACKs", async () => {
  const firstPage = Promise.withResolvers<{ activities: []; currentPage: number; totalPages: number; start: number }>();
  tasks.getTaskDayPage.mockReturnValueOnce(firstPage.promise);
  transport.fetch.mockImplementation(async () => ack());
  const first = click("horizon:tugas");
  const second = click("horizon:menu");
  try {
    await vi.waitFor(() => expect(transport.fetch.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual([
      "answerCallbackQuery", "answerCallbackQuery",
    ]));
    expect(tasks.getTaskDayPage).toHaveBeenCalledOnce();
  } finally {
    firstPage.resolve({ activities: [], currentPage: 0, totalPages: 1, start: 0 });
    await Promise.all([first, second]);
  }
  expect(transport.fetch.mock.calls.filter(([url]) => url.endsWith("/editMessageText"))
    .map(([, init]) => JSON.parse(String(init.body)).text)).toEqual([
    expect.stringContaining("Tugas Hari Ini"), "Pilih menu Horizon Journal.",
  ]);
});

it("sends pairing instructions in chat when Telegram rejects a callback alert", async () => {
  db.notificationChannel.findUnique.mockResolvedValue(null);
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url) => url.endsWith("/answerCallbackQuery")
    ? Response.json({ ok: false }, { status: 400 }) : ack());
  transport.fetch.mockImplementation(send);
  expect((await click("stale-button")).ok).toBe(true);
  expect(send.mock.calls.map(([url, init]) => [url.split("/").at(-1), JSON.parse(String(init.body)).text])).toEqual([
    ["answerCallbackQuery", expect.stringContaining("Hubungkan Telegram")],
    ["sendMessage", expect.stringContaining("Hubungkan Telegram")],
  ]);
});

it("waits for task commit before reporting completion and preserves the outcome on a failed ACK", async () => {
  const commit = Promise.withResolvers<void>();
  db.$transaction.mockImplementationOnce(async (run) => {
    const result = await run(db);
    await commit.promise;
    return result;
  });
  tasks.completePendingActivity.mockResolvedValue("completed");
  tasks.getTaskDayPage.mockResolvedValue({ activities: [], currentPage: 0, totalPages: 1, start: 0 });
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url) => url.endsWith("/answerCallbackQuery")
    ? Response.json({ ok: false }, { status: 503 }) : ack());
  transport.fetch.mockImplementation(send);
  const payload = `d.task.${(Math.floor(now.getTime() / 1000) + 60).toString(36)}`;
  const signature = telegramCallbackSignature(`${userId}:123:${payload}`)!.toString("base64url");
  const done = click(`${payload}.${signature}`);
  try {
    await vi.waitFor(() => expect(tasks.completePendingActivity).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalled();
    expect(tasks.getTaskDayPage).not.toHaveBeenCalled();
  } finally {
    commit.resolve();
    expect((await done).ok).toBe(true);
  }
  await deferred.mock.calls[0]![0]();
  expect(send.mock.calls.map(([, init]) => JSON.parse(String(init.body)).text)).toEqual([
    "Tugas ditandai selesai.", expect.stringContaining("Tugas Hari Ini"),
  ]);
});

it.each([
  ["message is not modified", 400, false],
  ["message to edit not found", 400, true],
  ["message can't be edited", 503, false],
  ["timeout", 0, false],
])("handles edit result %s (HTTP %s) without an unsafe retry", async (description, status, fallback) => {
  transport.fetch.mockImplementation(async (url) => {
    if (!url.endsWith("/editMessageText")) return ack();
    if (status === 0) throw new DOMException("Timed out", "TimeoutError");
    return Response.json({ ok: false, description: `Bad Request: ${description}` }, { status });
  });
  expect((await click("horizon:menu")).ok).toBe(true);
  expect(transport.fetch.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual([
    "answerCallbackQuery", "editMessageText", ...(fallback ? ["sendMessage"] : []),
  ]);
  expect(db.$transaction).not.toHaveBeenCalled();
});

it("sends only guarded completion feedback when both the edit and ACK are unconfirmed", async () => {
  tasks.completePendingActivity.mockResolvedValue("completed");
  tasks.getTaskDayPage.mockResolvedValue({ activities: [], currentPage: 0, totalPages: 1, start: 0 });
  transport.fetch.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
    .mockResolvedValueOnce(new Response("Unavailable", { status: 503 })).mockResolvedValueOnce(ack());
  const payload = `d.task.${(Math.floor(now.getTime() / 1000) + 60).toString(36)}`;
  const signature = telegramCallbackSignature(`${userId}:123:${payload}`)!.toString("base64url");
  expect((await click(`${payload}.${signature}`)).ok).toBe(true);
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  await deferred.mock.calls[0]![0]();
  expect(db.$queryRaw).toHaveBeenCalledTimes(3);
  expect(transport.fetch.mock.calls.map(([url, init]) => [url.split("/").at(-1), JSON.parse(String(init.body)).text])).toEqual([
    ["answerCallbackQuery", "Tugas ditandai selesai."],
    ["editMessageText", expect.stringContaining("Tugas Hari Ini")],
    ["sendMessage", "Tugas ditandai selesai."],
  ]);
});

it("does not send completion feedback to a chat that changed owners after commit", async () => {
  db.$queryRaw.mockResolvedValueOnce([{ userId }]).mockResolvedValueOnce([]);
  tasks.completePendingActivity.mockResolvedValue("completed");
  tasks.getTaskDayPage.mockRejectedValueOnce(new Error("Task read failed"));
  transport.fetch.mockResolvedValue(Response.json({ ok: false }, { status: 400 }));
  const payload = `d.task.${(Math.floor(now.getTime() / 1000) + 60).toString(36)}`;
  const signature = telegramCallbackSignature(`${userId}:123:${payload}`)!.toString("base64url");
  expect((await click(`${payload}.${signature}`)).ok).toBe(true);
  expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  expect(transport.fetch.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["answerCallbackQuery"]);
});

it("ignores callbacks with an invalid message ID", async () => {
  expect((await click("horizon:menu", -1)).ok).toBe(true);
  expect(transport.fetch).not.toHaveBeenCalled();
  expect(db.notificationChannel.findUnique).not.toHaveBeenCalled();
});

it("does not send a private fallback after chat ownership changes", async () => {
  db.$queryRaw.mockResolvedValueOnce([{ userId }]).mockResolvedValueOnce([]);
  tasks.getTaskDayPage.mockResolvedValue({ activities: [], currentPage: 0, totalPages: 1, start: 0 });
  transport.fetch.mockImplementation(async (url) => url.endsWith("/editMessageText")
    ? Response.json({ ok: false, description: "Bad Request: message to edit not found" }, { status: 400 }) : ack());
  expect((await click("horizon:tugas")).ok).toBe(true);
  expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  expect(transport.fetch.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["answerCallbackQuery", "editMessageText"]);
});

it("shares a successful bot lookup, invalidates on rotation, and retries invalid results", async () => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "cache-token");
  const bot = (username: string) => Response.json({ ok: true, result: { username } });
  transport.fetch.mockResolvedValueOnce(bot("First_bot")).mockResolvedValueOnce(bot("bad/name")).mockResolvedValueOnce(bot("Second_bot"));
  expect(await Promise.all([telegramBotUrl(), telegramBotUrl()])).toEqual(["https://t.me/First_bot", "https://t.me/First_bot"]);
  expect(transport.fetch).toHaveBeenCalledOnce();
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "rotated-token");
  await expect(telegramBotUrl()).rejects.toThrow("Bot Telegram sedang tidak dapat dihubungi");
  await expect(telegramBotUrl()).resolves.toBe("https://t.me/Second_bot");
  expect(transport.fetch).toHaveBeenCalledTimes(3);
  vi.setSystemTime(now.getTime() + 5 * 60_000);
  transport.fetch.mockResolvedValueOnce(bot("Renamed_bot"));
  await expect(telegramBotUrl()).resolves.toBe("https://t.me/Renamed_bot");
  expect(transport.fetch).toHaveBeenCalledTimes(4);
  expect(new Set(transport.fetch.mock.calls.map(([, init]) => Reflect.get(init, "dispatcher"))).size).toBe(1);
});
