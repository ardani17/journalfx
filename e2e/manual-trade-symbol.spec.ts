import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../prisma/client";
import { seedInstruments } from "../prisma/seed-instruments";
import { SESSION_COOKIE, signSession } from "../src/lib/session";

const prisma = createPrismaClient();
test.afterAll(() => prisma.$disconnect());

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`adds and reuses a symbol during manual trade entry on ${viewport.name}`, async ({ page, baseURL }, testInfo) => {
    const key = randomUUID();
    const symbol = `TEST-${key.slice(0, 8).toUpperCase()}`;
    const user = await prisma.user.create({ data: {
      googleSubject: `manual-symbol-${key}`, email: `manual-symbol-${key}@example.test`, name: "Manual Trade QA",
    } });
    try {
      const project = await prisma.project.create({ data: { userId: user.id, name: "Jurnal", initialCapital: 100 } });
      const account = await prisma.tradingAccount.create({ data: { userId: user.id, projectId: project.id, name: "Akun Utama" } });
      const hasSharedOptions = await prisma.instrument.count({ where: { ownerId: null } }) > 0;
      await page.setViewportSize(viewport);
      await page.context().addCookies([{
        url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
        value: await signSession({ sub: user.id, email: user.email, name: user.name }),
      }]);

      await page.goto("/journal/new");
      const instruments = page.getByLabel("Instrumen", { exact: true });
      if (!hasSharedOptions) await expect(instruments).toHaveValue("");
      await page.getByLabel("Lot", { exact: true }).fill("0.10");
      await page.getByLabel("Harga Pembukaan", { exact: true }).fill("1.245678");
      await page.getByLabel("Alasan Membuka Posisi", { exact: true }).fill("Catatan QA");

      const open = page.getByRole("button", { name: "Tambah simbol", exact: true });
      await open.click();
      const dialog = page.getByRole("dialog", { name: "Tambah simbol" });
      const code = dialog.getByLabel("Kode simbol");
      const save = dialog.getByRole("button", { name: "Simpan simbol" });
      await code.fill("  ");
      await save.click();
      await expect(dialog.getByRole("alert")).toHaveText("Kode simbol wajib diisi");
      await dialog.getByRole("button", { name: "Batal" }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByLabel("Alasan Membuka Posisi", { exact: true })).toHaveValue("Catatan QA");

      await open.click();
      await code.fill(` ${symbol.toLowerCase()} `);
      await page.screenshot({ path: testInfo.outputPath(`manual-symbol-${viewport.name}.png`) });
      await save.click();
      await expect(dialog).toBeHidden();
      await expect(instruments.locator("option:checked")).toHaveText(symbol);
      const selectedId = await instruments.inputValue();
      await expect(page.getByLabel("Lot", { exact: true })).toHaveValue("0.10");
      await expect(page.getByLabel("Harga Pembukaan", { exact: true })).toHaveValue("1.245678");

      await open.click();
      await code.fill(symbol);
      await save.click();
      await expect(dialog).toBeHidden();
      await expect(instruments.getByRole("option", { name: symbol, exact: true })).toHaveCount(1);
      await expect(instruments).toHaveValue(selectedId);

      await page.getByRole("button", { name: "Simpan Transaksi", exact: true }).click();
      await expect(page).toHaveURL(/\/journal\/(?!new$)[^/]+$/);
      const trade = await prisma.trade.findFirstOrThrow({ where: { userId: user.id }, include: { journal: true, instrument: true } });
      expect(trade).toMatchObject({ accountId: account.id, instrumentId: selectedId, journal: { entryReason: "Catatan QA" } });
      expect(trade.lot.toString()).toBe("0.1");
      expect(trade.entryPrice.toString()).toBe("1.245678");
      expect(trade.instrument.pricePrecision).toBe(6);

      await expect(page.getByLabel("P&L bersih broker (USD)", { exact: true })).toBeVisible();
      await page.goto("/journal/new");
      await instruments.selectOption({ label: symbol });
      await expect(instruments).toHaveValue(selectedId);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
}

test("USDJPY closes in account currency without inventing USD risk or deducting fees twice", async ({ page, baseURL }) => {
  await seedInstruments(prisma);
  const key = randomUUID();
  const user = await prisma.user.create({ data: {
    googleSubject: `manual-quote-${key}`, email: `manual-quote-${key}@example.test`, name: "Manual Quote QA",
  } });
  try {
    const project = await prisma.project.create({ data: { userId: user.id, name: "Jurnal", initialCapital: 100 } });
    const account = await prisma.tradingAccount.create({ data: { userId: user.id, projectId: project.id, name: "Cent", currency: "USC" } });
    await page.context().addCookies([{
      url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
      value: await signSession({ sub: user.id, email: user.email, name: user.name }),
    }]);
    const opened = await page.request.post("/api/trades", { data: {
      accountId: account.id, symbol: "USDJPY", direction: "LONG", lot: 0.2,
      entryPrice: 154.3, entryAt: "2026-11-10", initialStopLoss: 154, commission: 75,
    } });
    expect(opened.status()).toBe(201);
    const { data: trade } = await opened.json();
    expect(trade.initialRisk).toBeNull();
    const executionPath = `/api/trades/${trade.id}/executions`;
    for (const [kind, quantity] of [["PARTIAL_CLOSE", 0.1], ["CLOSE", 0.2]]) {
      const rejected = await page.request.post(executionPath, { data: { kind, quantity, price: 154.29 } });
      expect(rejected.status()).toBe(400);
      expect((await rejected.json()).error).toContain("P&L bersih dari broker (USC)");
    }
    expect(await prisma.accountTransaction.count({ where: { sourceTradeId: trade.id } })).toBe(0);

    await page.goto("/risk");
    await expect(page.getByText("1 dari 1 posisi terbuka tidak dihitung karena risiko dalam USD tidak diketahui.")).toBeVisible();
    await page.goto("/risk/calculator");
    const symbols = page.getByLabel("Instrumen", { exact: true });
    await expect(symbols.getByRole("option", { name: "XAUUSD", exact: true })).toHaveCount(1);
    await expect(symbols.getByRole("option", { name: "USDJPY", exact: true })).toHaveCount(0);
    await expect(symbols.getByRole("option", { name: "USDCAD", exact: true })).toHaveCount(0);
    const size = await page.request.post("/api/risk/position-size", { data: { symbol: "USDJPY", balance: 100, riskPct: 1, entry: 154.3, stopLoss: 154 } });
    expect(size.status()).toBe(400);
    expect((await size.json()).error).toContain("tidak dapat dihitung dalam USD");

    await page.goto(`/journal/${trade.id}`);
    const pnl = page.getByLabel("P&L bersih broker (USC)", { exact: true });
    const quantity = page.getByLabel(/Jumlah \(maks/);
    const price = page.getByLabel("Harga Penutupan", { exact: true });
    const submit = page.getByRole("button", { name: "Tutup Posisi", exact: true });
    await expect(pnl).toHaveAttribute("required", "");
    await quantity.fill("0.1");
    await price.fill("154.29");
    await pnl.fill("-125.25");
    await page.getByLabel("Komisi (USC)", { exact: true }).fill("50");
    async function closePosition() {
      const response = page.waitForResponse((r) => r.url().endsWith(executionPath) && r.request().method() === "POST");
      await submit.click();
      expect((await response).status()).toBe(201);
    }
    await closePosition();
    await expect(quantity).toHaveValue("0.1");
    await expect(pnl).toHaveValue("");
    await price.fill("154.30");
    await pnl.fill("0");
    await closePosition();
    await expect(submit).toHaveCount(0);

    const saved = await prisma.trade.findUniqueOrThrow({ where: { id: trade.id } });
    expect(saved).toMatchObject({ status: "CLOSED", initialRisk: null, actualR: null });
    expect(saved.realizedPnl?.toString()).toBe("-125.25");
    const ledger = await prisma.accountTransaction.findMany({ where: { sourceTradeId: trade.id } });
    expect(ledger.map(({ amount, currency }) => [amount.toString(), currency]).sort()).toEqual([["-125.25", "USC"], ["0", "USC"]]);
    const legacyWarning = page.getByText(/Bandingkan P&L penutupan lama/);
    await expect(legacyWarning).toHaveCount(0);

    // Fixture for a flagged historical trade with an incomplete prior close, not a production correction.
    await prisma.auditLog.create({ data: { userId: user.id, entity: "Trade", entityId: trade.id, action: "flag-legacy-quote-pnl" } });
    await prisma.tradeExecution.deleteMany({ where: { tradeId: trade.id, kind: "CLOSE" } });
    await prisma.tradeExecution.updateMany({ where: { tradeId: trade.id, kind: "PARTIAL_CLOSE" }, data: { realizedPnl: null } });
    await prisma.trade.update({ where: { id: trade.id }, data: { status: "PARTIAL" } });
    await page.reload();
    await expect(legacyWarning).toBeVisible();
    await expect(page.getByText(/P&L penutupan sebelumnya belum tersimpan/)).toBeVisible();
    await expect(submit).toHaveCount(0);
    const historicalClose = await page.request.post(executionPath, { data: { kind: "CLOSE", quantity: 0.1, price: 154.3, reportedNetPnl: "0" } });
    expect(historicalClose.status()).toBe(400);
    expect((await historicalClose.json()).error).toContain("P&L penutupan sebelumnya belum tersimpan");
    expect(await prisma.accountTransaction.count({ where: { sourceTradeId: trade.id } })).toBe(2);
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});
