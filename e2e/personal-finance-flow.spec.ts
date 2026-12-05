import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createPrismaClient } from "../prisma/client";
import { SESSION_COOKIE, signSession } from "../src/lib/session";

const prisma = createPrismaClient();
test.afterAll(() => prisma.$disconnect());

async function checkNoHorizontalOverflow(page: Page, width: number) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(metrics.innerWidth).toBe(width);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(width);
  expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(width);
}

test("personal finance menus (/expenses, /debts, /finance/cashflow) work end-to-end without duplicate inputs", async ({ page, baseURL }, testInfo) => {
  const fixture = randomUUID();
  const rateId = `fixture-pf-${fixture}`;
  const owner = await prisma.user.create({
    data: {
      googleSubject: `pf-owner-${fixture}`,
      email: `pf-${fixture}@example.test`,
      name: "Pengguna Uji Keuangan",
      timezone: "Asia/Jakarta",
    },
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const shot = (name: string) =>
    process.env.PF_SCREENSHOT_DIR ? path.join(process.env.PF_SCREENSHOT_DIR, name) : testInfo.outputPath(name);

  try {
    await prisma.project.create({
      data: { userId: owner.id, name: "Project Uji", initialCapital: 500 },
    });
    await prisma.exchangeRate.create({
      data: { id: rateId, pair: "USDIDR", source: "bi-jisdor", rate: 16_000, at: new Date() },
    });

    await page.context().addCookies([
      {
        url: baseURL!,
        name: SESSION_COOKIE,
        httpOnly: true,
        value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
      },
    ]);

    // 1. Verify /expenses has no duplicate cashflow input form and add a category
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/expenses");
    const financeTabs = page.getByRole("navigation", { name: "Tab keuangan" });
    await expect(financeTabs.getByText("Kebutuhan Bulanan")).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("button", { name: /Catat Pengeluaran\/Pemasukan/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Catat Transaksi/i })).toHaveCount(0);

    await page.getByRole("button", { name: "Tambah Kategori" }).click();
    const catDialog = page.getByRole("dialog", { name: "Tambah Kategori Kebutuhan" });
    await catDialog.getByLabel("Nama Kategori").fill("Kebutuhan Rumah");
    await catDialog.getByLabel("Nominal Bulanan (IDR)").fill("3000000");
    await catDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(page.getByRole("rowheader", { name: "Kebutuhan Rumah" })).toBeVisible();
    await checkNoHorizontalOverflow(page, 1440);

    // 2. Navigate to /finance/cashflow via FinanceTabs: verify single transaction input & round numbers work
    await financeTabs.getByRole("link", { name: "Arus Kas" }).click();
    await page.waitForURL("**/finance/cashflow");
    await expect(financeTabs.getByText("Arus Kas")).toHaveAttribute("aria-current", "page");
    await checkNoHorizontalOverflow(page, 1440);

    // Record round INCOME (5.000.000 - previously broken by HTML5 step="1000" min="1")
    await page.getByRole("button", { name: "Catat Transaksi" }).click();
    const cfDialog = page.getByRole("dialog", { name: "Catat Transaksi Keuangan" });
    await cfDialog.getByLabel("Jenis").selectOption("INCOME");
    await expect(cfDialog.getByLabel("Kategori Kebutuhan Bulanan")).toHaveCount(0);
    await cfDialog.getByLabel("Jumlah (IDR)").fill("5000000");
    await cfDialog.getByLabel("Jumlah (IDR)").press("Tab");
    await expect(cfDialog.getByLabel("Jumlah (IDR)")).toHaveValue("5.000.000");
    await cfDialog.getByLabel("Keterangan").fill("Gaji bulanan");
    await cfDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(cfDialog).toBeHidden();

    // Record categorized EXPENSE (1.200.000) + disposable EXPENSE (200.000) to test reversal
    await page.getByRole("button", { name: "Catat Transaksi" }).click();
    await cfDialog.getByLabel("Jenis").selectOption("EXPENSE");
    await cfDialog.getByLabel("Jumlah (IDR)").fill("1200000");
    await cfDialog.getByLabel("Kategori Kebutuhan Bulanan").selectOption({ label: "Kebutuhan Rumah" });
    await cfDialog.getByLabel("Keterangan").fill("Belanja bulanan");
    await cfDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(cfDialog).toBeHidden();

    await page.getByRole("button", { name: "Catat Transaksi" }).click();
    await cfDialog.getByLabel("Jumlah (IDR)").fill("200000");
    await cfDialog.getByLabel("Keterangan").fill("Salah input parkir");
    await cfDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(cfDialog).toBeHidden();

    // Reverse the mistaken 200.000 expense -> must display +Rp200.000 reversal row (no double minus)
    const mistakenRow = page.locator("tr", { hasText: "Salah input parkir" });
    await mistakenRow.getByRole("button", { name: "Batalkan transaksi" }).click();
    await expect(page.locator("tr", { hasText: "Pembatalan: Salah input parkir" })).toContainText("+Rp200.000");
    await expect(page.getByText("Rp5.000.000").first()).toBeVisible();
    await expect(page.getByText("Rp1.200.000").first()).toBeVisible();
    await expect(page.getByText("Rp3.800.000").first()).toBeVisible();

    // Verify /expenses automatically reflects Rp1.200.000 spent without double input
    await financeTabs.getByRole("link", { name: "Kebutuhan Bulanan" }).click();
    await page.waitForURL("**/expenses");
    await expect(page.getByText("Terpakai Rp1.200.000")).toBeVisible();
    await page.screenshot({ path: shot("expenses-desktop-1440.png"), fullPage: true, animations: "disabled" });

    // 3. Navigate to /debts: verify zero duplicate cashflow form, add & delete mistaken debt
    await financeTabs.getByRole("link", { name: "Hutang" }).click();
    await page.waitForURL("**/debts");
    await expect(financeTabs.getByText("Hutang")).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("button", { name: /Catat Transaksi/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Catat Pengeluaran/i })).toHaveCount(0);

    await page.getByRole("button", { name: "Tambah Hutang" }).click();
    const debtDialog = page.getByRole("dialog", { name: "Tambah Hutang" });
    await debtDialog.getByLabel("Nama", { exact: true }).fill("Hutang Salah Input");
    await debtDialog.getByLabel("Pokok (IDR)").fill("500000");
    await debtDialog.getByLabel("Jadwal Pembayaran").selectOption("monthly");
    await debtDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(debtDialog).toBeHidden();
    await expect(page.getByText("Hutang Salah Input")).toBeVisible();

    await page.getByRole("button", { name: "Hapus Hutang Salah Input" }).click();
    const delDebtDialog = page.getByRole("dialog", { name: "Hapus Hutang" });
    await delDebtDialog.getByRole("button", { name: "Hapus Hutang" }).click();
    await expect(delDebtDialog).toBeHidden();
    await expect(page.getByText("Hutang Salah Input")).toHaveCount(0);

    // Add real monthly debt, edit creditor & dueDay, record payment, verify sync in Arus Kas, then reverse
    await page.getByRole("button", { name: "Tambah Hutang" }).click();
    await debtDialog.getByLabel("Nama", { exact: true }).fill("Pinjaman Modal");
    await debtDialog.getByLabel("Kreditor").fill("Bank A");
    await debtDialog.getByLabel("Pokok (IDR)").fill("2.000.000");
    await debtDialog.getByLabel("Jadwal Pembayaran").selectOption("monthly");
    await debtDialog.getByLabel("Cicilan per Periode (IDR)").fill("500.000");
    await debtDialog.getByLabel("Tanggal Jatuh Tempo Bulanan (1–31)").fill("15");
    await debtDialog.getByLabel("Bunga").selectOption("known");
    await debtDialog.getByLabel("Bunga per Tahun (%)").fill("12");
    await debtDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(debtDialog).toBeHidden();
    await expect(page.getByText("Pinjaman Modal")).toBeVisible();
    await expect(page.getByText("Jatuh tempo tanggal 15 setiap bulan")).toBeVisible();

    // Edit terms/creditor
    await page.getByRole("button", { name: "Edit Ketentuan" }).click();
    const editDebtDialog = page.getByRole("dialog", { name: "Edit Ketentuan Hutang" });
    const debtName = editDebtDialog.getByLabel("Nama", { exact: true });
    await debtName.fill("   ");
    await editDebtDialog.getByLabel("Kreditor").fill("Bank B");
    await editDebtDialog.getByLabel("Tanggal Jatuh Tempo Bulanan (1–31)").fill("20");
    await editDebtDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(editDebtDialog.getByRole("alert")).toHaveText("Nama hutang minimal 2 karakter");
    await debtName.fill("Pinjaman Modal");
    await editDebtDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(editDebtDialog).toBeHidden();
    await expect(page.getByText("· Bank B")).toBeVisible();
    await expect(page.getByText("Jatuh tempo tanggal 20 setiap bulan")).toBeVisible();

    // Record debt payment (total 550.000 incl. 50.000 interest -> principal drops by 500.000 to 1.500.000)
    await page.getByRole("button", { name: "Catat Pembayaran" }).click();
    const payDialog = page.getByRole("dialog", { name: "Catat Pembayaran Hutang" });
    await expect(payDialog).toContainText("otomatis tercatat sebagai pengeluaran di Arus Kas");
    await payDialog.getByLabel("Total Pembayaran (IDR)").fill("550.000");
    await payDialog.getByLabel("Porsi Bunga (IDR)").fill("50.000");
    await payDialog.getByRole("button", { name: "Simpan Pembayaran" }).click();
    await expect(payDialog).toBeHidden();
    await expect(page.getByText("Rp1.500.000").first()).toBeVisible();
    await expect(page.getByText("25.0% lunas")).toBeVisible();
    // Cannot delete debt with active payment
    await expect(page.getByRole("button", { name: "Hapus Pinjaman Modal" })).toHaveCount(0);
    await page.screenshot({ path: shot("debts-desktop-1440.png"), fullPage: true, animations: "disabled" });

    // Check /finance/cashflow shows linked Hutang expense without manual reverse button
    await financeTabs.getByRole("link", { name: "Arus Kas" }).click();
    await page.waitForURL("**/finance/cashflow");
    const debtCfRow = page.locator("tr", { hasText: "Pembayaran hutang: Pinjaman Modal" });
    await expect(debtCfRow).toContainText("−Rp550.000");
    await expect(debtCfRow.getByRole("link", { name: "Hutang →" })).toBeVisible();
    await expect(debtCfRow.getByRole("button", { name: "Batalkan transaksi" })).toHaveCount(0);
    await page.screenshot({ path: shot("cashflow-desktop-1440.png"), fullPage: true, animations: "disabled" });

    // Reverse debt payment from /debts -> principal restored to 2.000.000 & cashflow reconciled
    await debtCfRow.getByRole("link", { name: "Hutang →" }).click();
    await page.waitForURL("**/debts**");
    await page.getByRole("button", { name: /Batalkan pembayaran/i }).click();
    const revPayDialog = page.getByRole("dialog", { name: "Batalkan Pembayaran Hutang" });
    const reversed = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/reverse"));
    await revPayDialog.getByRole("button", { name: "Batalkan Pembayaran" }).click();
    const reversal = await reversed;
    expect(reversal.status(), await reversal.text()).toBe(201);
    await expect(revPayDialog).toBeHidden();
    await expect(page.getByText("0.0% lunas")).toBeVisible();
    await expect(page.getByRole("button", { name: "Hapus Pinjaman Modal" })).toHaveCount(0);
    await expect(page.getByText("Dibatalkan", { exact: true })).toBeVisible();

    await financeTabs.getByRole("link", { name: "Arus Kas" }).click();
    await page.waitForURL("**/finance/cashflow");
    await expect(page.locator("tr", { hasText: "Pembatalan pembayaran hutang: Pinjaman Modal" })).toContainText("+Rp550.000");
    await expect(page.getByText("Rp3.800.000").first()).toBeVisible();

    // Six active payments and an older reversal must all be reachable without expanding by default.
    const { id: debtId } = await prisma.debt.findFirstOrThrow({ where: { userId: owner.id, name: "Pinjaman Modal" } });
    for (const totalAmount of [10_000, 20_000, 30_000, 40_000, 50_000, 60_000]) {
      const response = await page.request.post(`/api/debts/${debtId}/payments`, { data: { totalAmount } });
      expect(response.status()).toBe(201);
    }
    await page.goto("/debts");
    const history = page.locator("summary").filter({ hasText: "Riwayat pembayaran lainnya" });
    const reverseButtons = page.getByRole("button", { name: /Batalkan pembayaran/i });
    await expect(history).toHaveText("Riwayat pembayaran lainnya (4)");
    await expect(reverseButtons).toHaveCount(3);
    await expect(page.getByText("Dibatalkan", { exact: true })).toBeHidden();
    await history.press("Enter");
    await expect(reverseButtons).toHaveCount(6);
    await expect(page.getByText("Dibatalkan", { exact: true })).toBeVisible();

    // 4. Mobile viewports 390x844 and 360x800 across all 3 pages (no horizontal overflow)
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      for (const [route, shotName] of [
        ["/expenses", "expenses-mobile-390.png"],
        ["/debts", "debts-mobile-390.png"],
        ["/finance/cashflow", "cashflow-mobile-390.png"],
      ] as const) {
        await page.goto(route);
        await checkNoHorizontalOverflow(page, width);
        if (width === 390) await page.screenshot({ path: shot(shotName), fullPage: true, animations: "disabled" });
      }
    }

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await prisma.$transaction([
      prisma.exchangeRate.deleteMany({ where: { id: rateId } }),
      prisma.auditLog.deleteMany({ where: { userId: owner.id } }),
      prisma.user.deleteMany({ where: { id: owner.id } }),
    ]);
  }
});
