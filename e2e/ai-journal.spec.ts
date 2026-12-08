import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { createPrismaClient } from "../prisma/client";
import { AI_JOURNAL_PROVIDER_TIMEOUT_MS } from "../src/lib/ai-journal";
import { SESSION_COOKIE, signSession } from "../src/lib/session";

const mode = process.env.AI_JOURNAL_E2E_MODE ?? "mock";
const liveResponseTimeout = AI_JOURNAL_PROVIDER_TIMEOUT_MS + 15_000;
if (mode === "live") test.describe.configure({ timeout: 2 * liveResponseTimeout + 30_000 });
const db = createPrismaClient();
const fixtureIds: string[] = [];
let mockProvider: Server | undefined;
let providerGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let failProvider = false;
let longReport = false;
const seenExports: { metrics: { netPnlUsd: string }; coverage: { withJournal: number } }[] = [];

test.beforeAll(async () => {
  if (mode !== "mock") return;

  const server = createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      await providerGate?.promise;
      if (failProvider) {
        response.writeHead(503).end();
        return;
      }
      const { messages } = JSON.parse(raw);
      const data = JSON.parse(messages[1].content);
      seenExports.push(data);
      const sessions: { id: string; netPnlUsd: string }[] = data.breakdowns.session;
      const winner = sessions.find(({ netPnlUsd }) => Number(netPnlUsd) > 0);
      const loser = sessions.find(({ netPnlUsd }) => Number(netPnlUsd) < 0);
      const standard = {
        summary: "Evaluasi seluruh trade tertutup.",
        strengths: winner ? [{ text: "Pertahankan eksekusi yang konsisten pada kelompok dengan hasil positif.", evidenceIds: [winner.id] }] : [],
        mistakes: loser ? [{ text: "Tinjau ada tidaknya pola kesalahan dalam kelompok ini.", evidenceIds: [loser.id] }] : [],
        actionPlan: [{ text: "Tinjau alasan entry dan exit selama sesi berikutnya.", evidenceIds: ["overview"] }],
      };
      const paragraph = "Tinjau keputusan masuk dan keluar berdasarkan bukti, lalu bandingkan disiplin risiko pada setiap sesi. ";
      const longer = (section: string, evidenceId: string) => Array.from({ length: 3 }, (_, index) => ({
        text: section + " " + (index + 1) + ". " + paragraph.repeat(6) + "Selesai meninjau bukti.",
        evidenceIds: [evidenceId],
      }));
      const content = JSON.stringify(longReport ? {
        summary: standard.summary + " " + paragraph.repeat(12).trim(),
        strengths: longer("Kekuatan", winner?.id ?? "overview"),
        mistakes: longer("Kesalahan", loser?.id ?? "overview"),
        actionPlan: longer("Aturan perbaikan", "overview"),
      } : standard);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content } }] }));
    } catch {
      response.writeHead(400).end();
    }
  });
  mockProvider = server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(3216, "127.0.0.1", resolve);
  });
});

test.afterEach(async () => {
  providerGate?.resolve();
  providerGate = undefined;
  failProvider = false;
  longReport = false;
  seenExports.length = 0;
  if (fixtureIds.length > 0) {
    const ids = fixtureIds.splice(0);
    await db.aiJournalRateLimit.deleteMany({ where: { key: { in: ids.map((id) => `user:${id}`) } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
  }
});

test.afterAll(async () => {
  const server = mockProvider;
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await db.$disconnect();
});

async function openReports(page: Page, sample: Array<{ pnl: number; session?: string; actualR?: number }>, currency = "USD") {
  const run = randomUUID();
  const user = await db.user.create({ data: { email: `ai-qa-${run}@example.invalid`, name: "AI Journal QA", googleSubject: `ai-qa-${run}` } });
  fixtureIds.push(user.id);
  const project = await db.project.create({ data: { userId: user.id, name: "QA", initialCapital: 100 } });
  const account = await db.tradingAccount.create({ data: { userId: user.id, projectId: project.id, name: "QA", currency } });
  const instrument = await db.instrument.create({ data: { ownerId: user.id, symbol: "QAAI", name: "Synthetic instrument", category: "metal" } });
  await db.trade.createMany({ data: sample.map(({ pnl, session, actualR }) => ({
    userId: user.id,
    accountId: account.id,
    instrumentId: instrument.id,
    direction: "LONG",
    status: "CLOSED",
    lot: 1,
    entryPrice: 100,
    initialStopLoss: 90,
    realizedPnl: pnl,
    actualR,
    entryAt: new Date("2020-01-01T09:00:00Z"),
    exitAt: new Date("2020-01-01T10:00:00Z"),
    session,
  })) });
  const base = test.info().project.use.baseURL!;
  await page.context().addCookies([{
    url: base,
    name: SESSION_COOKIE,
    value: await signSession({ sub: user.id, email: user.email, name: user.name }),
    httpOnly: true,
    secure: new URL(base).protocol === "https:",
    sameSite: "Lax",
  }]);
  await page.goto("/analytics");
  await expect(page.getByRole("heading", { name: "Hasil Analisis AI", exact: true })).toBeVisible();
  return user.id;
}

async function generate(page: Page, button = "Buat analisis AI") {
  const response = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/analytics/journal-insights", {
    timeout: mode === "live" ? liveResponseTimeout : 25_000,
  });
  await page.getByRole("button", { name: button, exact: true }).click();
  return response;
}

const journalFreeSample = [{ pnl: 30, actualR: 2 }, { pnl: -10, actualR: -1 }, { pnl: 0 }];

test("explains why AI needs more closed trades", async ({ page }) => {
  await openReports(page, [{ pnl: 30 }]);
  await expect(page.getByRole("button", { name: "Buat analisis AI" })).toBeDisabled();
  await expect(page.getByText("Analisis AI membutuhkan minimal 3 trade tertutup dengan P/L tercatat.")).toBeVisible();
});

test("records an explicit noncompliant trade and clears a prior journal answer", async ({ page }) => {
  const userId = await openReports(page, [{ pnl: 30 }]);
  const { id } = await db.trade.findFirstOrThrow({ where: { userId }, select: { id: true } });
  await page.goto(`/journal/${id}`);
  await page.getByRole("tab", { name: "Psikologi dan Jurnal" }).click();
  const compliant = page.getByLabel("Patuh pada rencana");
  await expect(compliant).toHaveValue("");

  for (const value of ["true", "false", ""]) {
    const saved = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/trades/${id}/journal` && response.request().method() === "PUT");
    await compliant.selectOption(value);
    await page.getByRole("button", { name: "Simpan Jurnal" }).click();
    expect((await saved).ok()).toBe(true);
    expect(await db.tradeJournal.findUnique({ where: { tradeId: id }, select: { compliant: true } }))
      .toEqual({ compliant: value === "" ? null : value === "true" });
  }
});

test("explains unavailable configuration and keeps rule-based insights visible", async ({ page }) => {
  test.skip(mode !== "disabled", "Run with AI_JOURNAL_E2E_MODE=disabled.");
  await openReports(page, journalFreeSample);
  await expect(page.getByRole("button", { name: "Buat analisis AI" })).toBeDisabled();
  await expect(page.getByText("Penyedia AI belum dikonfigurasi.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Insight berbasis aturan" })).toBeVisible();
  expect((await page.request.post("/api/analytics/journal-insights")).status()).toBe(503);
});

test("compares opposite sessions using each signed-in account's full history", async ({ page }) => {
  test.skip(mode === "disabled", "Requires an AI provider.");
  for (const { london, newYork, winner, loser, winnerTotal, loserTotal } of [
    { london: 30, newYork: -10, winner: "London", loser: "New York", winnerTotal: "$90,00", loserTotal: "−$30,00" },
    { london: -8, newYork: 20, winner: "New York", loser: "London", winnerTotal: "$60,00", loserTotal: "−$24,00" },
  ]) {
    await openReports(page, [
      ...Array.from({ length: 3 }, () => ({ pnl: london, session: "london" })),
      ...Array.from({ length: 3 }, () => ({ pnl: newYork, session: "newyork" })),
    ]);
    const response = await generate(page);
    expect(response.status(), await response.text()).toBe(200);
    const findings = page.getByRole("region", { name: "Laporan analisis AI" });
    await expect(findings.getByText("6 trade dianalisis", { exact: false })).toBeVisible();
    await expect(findings.getByRole("heading", { name: "Apa yang Sudah Benar" })).toBeVisible();
    await expect(findings.getByRole("heading", { name: "Apa yang Salah" })).toBeVisible();
    if (mode === "mock") {
      await expect(findings.getByText(`${winner} · 3 trade · P/L ${winnerTotal}`, { exact: false })).toBeVisible();
      await expect(findings.getByText(`${loser} · 3 trade · P/L ${loserTotal}`, { exact: false })).toBeVisible();
    }
  }
});

test("shows evidence and a review action for closed trades without journal entries", async ({ page }) => {
  test.skip(mode === "disabled", "Requires an AI provider.");
  await openReports(page, journalFreeSample);
  const response = await generate(page);
  expect(response.status(), await response.text()).toBe(200);
  const report = page.getByRole("region", { name: "Laporan analisis AI" });
  await expect(report.getByText("3 trade dianalisis · Rentang tanggal pembukaan: 1 Jan 2020")).toBeVisible();
  await expect(report.getByText("P&L neto trade tertutup (USD)", { exact: true })).toBeVisible();
  await expect(report.getByText("$20,00", { exact: true })).toBeVisible();
  await expect(report.getByText("Fee ledger terpisah tidak dialokasikan ke trade atau strategi.", { exact: false })).toBeVisible();
  await expect(report.getByText("33,33%", { exact: true })).toBeVisible();
  await expect(report.getByText("Rata-rata R 0,50R dari 2 trade.")).toBeVisible();
  await expect(report.getByRole("heading", { name: "Evaluasi & Rencana Perbaikan" })).toBeVisible();
});

test("distinguishes standalone ledger fees from USC trade P&L in analytics and the AI report", async ({ page }) => {
  test.skip(mode !== "mock", "Requires a deterministic report.");
  const userId = await openReports(page, [{ pnl: 1000 }, { pnl: 0 }, { pnl: 0 }], "USC");
  const trade = await db.trade.findFirstOrThrow({ where: { userId, realizedPnl: 1000 } });
  const ledger = { userId, accountId: trade.accountId, currency: "USC", occurredAt: new Date("2020-01-02T10:00:00Z") };
  await db.accountTransaction.createMany({ data: [
    { ...ledger, type: "REALIZED_PNL", amount: 1000, sourceTradeId: trade.id },
    { ...ledger, type: "FEE", amount: -100 },
  ] });
  await page.reload();
  const strategyTable = page.getByRole("table", { name: /P&L trade per strategi \(USD\)/ });
  await expect(strategyTable.getByRole("cell", { name: "+$10,00", exact: true })).toBeVisible();
  await expect(page.getByText("Total P/L", { exact: true }).locator("..")).toContainText("+$9,00");

  const filters = new URLSearchParams({ accountId: trade.accountId, from: "2020-01-02", to: "2020-01-03" });
  const response = await page.request.get(`/api/analytics/summary?${filters}`);
  expect(await response.json()).toMatchObject({ ok: true, data: {
    core: { netPnl: "900", closedTrades: 0 },
    strategies: [{ netPnl: "10", trades: 3 }],
    meta: { core: { currency: "USC" }, strategies: { currency: "USD" } },
  } });
  expect((await generate(page)).status()).toBe(200);
  const report = page.getByRole("region", { name: "Laporan analisis AI" });
  await expect(report.getByText("P&L neto trade tertutup (USD)", { exact: true }).locator("..")).toContainText("$10,00");

  const { projectId } = await db.tradingAccount.findUniqueOrThrow({ where: { id: trade.accountId } });
  const usd = await db.tradingAccount.create({ data: { userId, projectId, name: "QA USD", currency: "USD" } });
  await db.accountTransaction.deleteMany({ where: { userId, type: "FEE" } });
  await db.accountTransaction.create({ data: { ...ledger, currency: "USD", accountId: usd.id, type: "REALIZED_PNL", amount: 20 } });
  await page.goto("/journal");
  await expect(page.getByText("P&L Neto", { exact: true }).locator("..")).toContainText("+$30,00");
  await page.goto(`/journal?accountId=${trade.accountId}`);
  await expect(page.getByText("P&L Neto", { exact: true }).locator("..")).toContainText("+1.000,00 USC");
  await page.goto("/calendar?m=2020-01");
  await expect(page.locator("#day-2020-01-02")).toContainText("+$30,00");
  await page.goto("/dashboard");
  await expect(page.getByText("Saldo Saat Ini", { exact: true }).locator("..")).toContainText("$30,00");
});

test("requests a new analysis for unchanged data and reflects the next saved database change", async ({ page }) => {
  test.skip(mode !== "mock", "Requires provider payload observations.");
  const userId = await openReports(page, journalFreeSample);
  const clearQuota = () => db.aiJournalRateLimit.delete({ where: { key: "user:" + userId } });
  expect((await generate(page)).status()).toBe(200);
  await clearQuota();
  expect((await generate(page)).status()).toBe(200);
  await clearQuota();
  const trade = await db.trade.findFirstOrThrow({ where: { userId, realizedPnl: 30 } });
  await db.trade.update({ where: { id: trade.id }, data: {
    realizedPnl: 40, journal: { create: { compliant: false } },
  } });
  expect((await generate(page)).status()).toBe(200);
  expect(seenExports.map((snapshot) => [snapshot.metrics.netPnlUsd, snapshot.coverage.withJournal]))
    .toEqual([["20", 0], ["20", 0], ["30", 1]]);
  await expect(page.getByRole("region", { name: "Laporan analisis AI" }).getByText("$30,00", { exact: true })).toBeVisible();
});

test("downloads a report, saves it once, and keeps the saved snapshot private", async ({ page }) => {
  test.skip(mode !== "mock", "Requires a deterministic report.");
  longReport = true;
  const userId = await openReports(page, [
    { pnl: 30, actualR: 2, session: "london" },
    { pnl: -10, actualR: -1, session: "newyork" },
    { pnl: 0 },
  ]);
  const generated = await generate(page);
  expect(generated.status()).toBe(200);
  const { data: { reportId, receipt, ...analysis } } = await generated.json();

  const [current] = await Promise.all([
    page.waitForEvent("download", { timeout: 10_000 }),
    page.getByRole("button", { name: "Unduh PDF" }).click({ timeout: 10_000 }),
  ]);
  expect(current.suggestedFilename()).toMatch(/^analisis-ai-\d{4}-\d{2}-\d{2}-\d{4}-[a-f0-9]{8}\.pdf$/);
  const pdfPath = test.info().outputPath("laporan-analisis.pdf");
  await current.saveAs(pdfPath);
  expect((await readFile(pdfPath)).subarray(0, 5).toString()).toBe("%PDF-");

  const emptyHistory = await page.request.get("/analytics/analisis-tersimpan", { timeout: 10_000 });
  expect(await emptyHistory.text()).toContain("Belum ada analisis tersimpan.");

  await page.getByRole("button", { name: "Simpan analisis" }).click({ timeout: 10_000 });
  await expect(page.getByRole("status").filter({ hasText: "Analisis tersimpan." })).toBeVisible();
  const saveAgain = await page.request.post("/api/analytics/journal-insights/saved", {
    data: { reportId, receipt, analysis }, timeout: 10_000,
  });
  expect(await saveAgain.json()).toMatchObject({ ok: true, data: { id: reportId } });
  const tampered = await page.request.post("/api/analytics/journal-insights/saved", {
    data: { reportId, receipt, analysis: { ...analysis, summary: "Hasil diubah." } },
  });
  expect(tampered.status()).toBe(403);

  await db.trade.updateMany({ where: { userId }, data: { realizedPnl: 1000 } });
  await page.getByRole("link", { name: "Riwayat analisis" }).click();
  await expect(page.getByRole("link", { name: "Buka laporan" })).toHaveCount(1);
  await page.getByRole("link", { name: "Buka laporan" }).click();
  await expect(page.getByRole("region", { name: "Laporan analisis AI" }).getByText("$20,00", { exact: true })).toBeVisible();
  const savedUrl = page.url();
  const [savedPdf] = await Promise.all([
    page.waitForEvent("download", { timeout: 10_000 }),
    page.getByRole("button", { name: "Unduh PDF" }).click({ timeout: 10_000 }),
  ]);
  expect(savedPdf.suggestedFilename()).toBe(current.suggestedFilename());
  expect(seenExports).toHaveLength(1);

  await openReports(page, journalFreeSample);
  expect((await page.goto(savedUrl))?.status()).toBe(404);
  const foreignPdf = await page.request.post("/api/analytics/journal-insights/pdf", {
    data: { source: "saved", reportId },
  });
  expect(foreignPdf.status()).toBe(404);
  const foreignSave = await page.request.post("/api/analytics/journal-insights/saved", {
    data: { reportId, receipt, analysis },
  });
  expect(foreignSave.status()).toBe(403);
});

test("shows elapsed analysis time, explains quota, and resets the timer on retry", async ({ page }) => {
  test.skip(mode !== "mock", "Requires control over the mock provider.");
  const userId = await openReports(page, journalFreeSample);
  const key = `user:${userId}`;
  expect((await generate(page)).status()).toBe(200);
  await db.aiJournalRateLimit.delete({ where: { key } });
  await page.clock.install();
  providerGate = Promise.withResolvers<void>();
  failProvider = true;
  const failed = generate(page);
  const timer = page.getByRole("timer", { name: "Waktu analisis berjalan" });
  await expect(page.getByText("Analisis transaksi sedang diproses.")).toBeVisible();
  await expect(timer).toHaveText(/00:0[01] \/ 05:00/);
  await page.clock.fastForward(4_000);
  await expect(timer).toHaveText(/00:0[4-6] \/ 05:00/);
  providerGate.resolve();
  providerGate = undefined;
  expect((await failed).status()).toBe(502);
  await expect(page.getByRole("alert").filter({ hasText: /gagal dibuat/ })).toBeVisible();
  await expect(timer).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Hasil terakhir", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Insight berbasis aturan" })).toBeVisible();

  failProvider = false;
  await db.aiJournalRateLimit.update({ where: { key }, data: { windowStart: new Date(Date.now() + 60_000) } });
  expect((await generate(page, "Coba lagi")).status()).toBe(429);
  await expect(page.getByRole("alert").filter({ hasText: "Batas permintaan insight AI tercapai." })).toBeVisible();

  await db.aiJournalRateLimit.delete({ where: { key } });
  providerGate = Promise.withResolvers<void>();
  const retried = generate(page, "Coba lagi");
  await expect(timer).toHaveText(/00:0[01] \/ 05:00/);
  providerGate.resolve();
  providerGate = undefined;
  expect((await retried).status()).toBe(200);
  await expect(timer).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Laporan analisis AI", exact: true })).toBeVisible();
});
