import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as webhook } from "@/app/api/integrations/telegram/webhook/route";
import { zonedPeriod } from "@/lib/dates";
import { fmtUSDdelta } from "@/lib/money";
import { weeklySummary } from "@/server/services/ledger";
import { telegramCallbackSignature, telegramWebhookSecret } from "@/server/services/notify-channels";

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

function click(data: string) {
  return webhook(new Request("https://example.test/api/integrations/telegram/webhook", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret()! },
    body: JSON.stringify({ callback_query: { id: "click", from: { id: 123 }, message: { chat: { id: 123, type: "private" } }, data } }),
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
  vi.unstubAllGlobals();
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
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/answerCallbackQuery")) return pendingAck.promise;
    sent(JSON.parse(String(init.body)).text);
    return ack();
  }));

  const finished = vi.fn();
  const done = click("horizon:ringkasan").then(finished);
  try {
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    expect(finished).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.accountTransaction.findMany.mock.calls.map(([query]) => query.where)).toEqual([
      { userId, occurredAt: { gte: window.start, lt: window.end } }, { id: { in: ["prior"] } },
    ]);
  } finally {
    pendingAck.resolve(ack());
    await done;
  }

  db.user.findUnique.mockResolvedValue({ timezone });
  const expected = await weeklySummary(userId, now);
  expect([expected.tradesCount, expected.realizedPnl.toString(), expected.returnPct?.toString()]).toEqual([1, "40", "40"]);
  expect(sent).toHaveBeenCalledWith(expect.stringContaining(`P&L terealisasi ${fmtUSDdelta(expected.realizedPnl)}\nJumlah transaksi 1`));
});

it("sends pairing instructions in chat when Telegram rejects a callback alert", async () => {
  db.notificationChannel.findUnique.mockResolvedValue(null);
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url) => url.endsWith("/answerCallbackQuery")
    ? Response.json({ ok: false }, { status: 400 }) : ack());
  vi.stubGlobal("fetch", send);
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
  vi.stubGlobal("fetch", send);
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
  const texts = send.mock.calls.map(([, init]) => JSON.parse(String(init.body)).text);
  expect(texts).toEqual(["Tugas ditandai selesai.", expect.stringContaining("Tugas Hari Ini"), "Tugas ditandai selesai."]);
});
