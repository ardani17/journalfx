import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../prisma/client";
import { SESSION_COOKIE, signSession } from "../src/lib/session";
import { zonedPeriod } from "../src/lib/dates";

const prisma = createPrismaClient();
test.afterAll(() => prisma.$disconnect());

test("expenses page fits mobile viewports without overflow and supports full category & transaction lifecycle", async ({ page, baseURL }, testInfo) => {
  const fixture = randomUUID();
  const rateId = `fixture-expenses-${fixture}`;
  const owner = await prisma.user.create({
    data: {
      googleSubject: `expenses-owner-${fixture}`,
      email: `expenses-${fixture}@example.test`,
      name: "Pemilik Uji",
      timezone: "Asia/Jakarta",
    },
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    await prisma.project.create({
      data: { userId: owner.id, name: "Project Utama", initialCapital: 200 },
    });
    await prisma.exchangeRate.create({
      data: { id: rateId, pair: "USDIDR", source: "bi-jisdor", rate: 16_200, at: new Date() },
    });

    // Seed previous month's budget with one active category and one soft-deleted category
    const current = zonedPeriod("MONTHLY", new Date(), owner.timezone);
    const prevDate = new Date(current.start.getTime() - 5 * 24 * 60 * 60 * 1000);
    const prev = zonedPeriod("MONTHLY", prevDate, owner.timezone);
    await prisma.budget.create({
      data: {
        userId: owner.id,
        periodStart: prev.start,
        periodEnd: prev.end,
        categories: {
          create: [
            { userId: owner.id, name: "Kebutuhan Dapur", plannedAmount: 7_000_000, order: 0, isActive: true },
            { userId: owner.id, name: "Langganan Dihapus", plannedAmount: 500_000, order: 1, isActive: false },
          ],
        },
      },
    });

    await page.context().addCookies([
      {
        url: baseURL!,
        name: SESSION_COOKIE,
        httpOnly: true,
        value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
      },
    ]);

    // 1. Mobile 390x844 check (no horizontal overflow, deleted category not carried over)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/expenses");

    await expect(page.getByRole("heading", { name: "Keuangan Pribadi" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Kelola alokasi laba →" })).toHaveAttribute("href", "/finance/allocation");
    await expect(page.getByRole("button", { name: /Catat Pengeluaran\/Pemasukan/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Catat di Arus Kas" })).toHaveAttribute("href", "/finance/cashflow?catat=pengeluaran");
    await expect(page.getByRole("group", { name: "Kebutuhan Dapur" })).toBeVisible();
    await expect(page.getByText("Langganan Dihapus")).toHaveCount(0);

    const checkNoHorizontalOverflow = async (width: number) => {
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyScrollWidth: document.body.scrollWidth,
      }));
      expect(metrics.innerWidth).toBe(width);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(width);
      expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(width);
    };

    const shot = (name: string) =>
      process.env.EXPENSES_SCREENSHOT_DIR ? path.join(process.env.EXPENSES_SCREENSHOT_DIR, name) : testInfo.outputPath(name);

    await checkNoHorizontalOverflow(390);
    await page.screenshot({ path: shot("expenses-mobile-390-initial.png"), fullPage: true });

    // 2. Narrow Android 360x800 check
    await page.setViewportSize({ width: 360, height: 800 });
    await checkNoHorizontalOverflow(360);

    // Back to 390x844 for mobile interaction lifecycle
    await page.setViewportSize({ width: 390, height: 844 });

    // 3. Add a new category with raw digits -> formats on blur without changing the amount
    await page.getByRole("button", { name: "Tambah Kategori" }).click();
    const addDialog = page.getByRole("dialog", { name: "Tambah Kategori Kebutuhan" });
    await addDialog.getByLabel("Nama Kategori").fill("Listrik & Internet");
    const categoryAmount = addDialog.getByLabel("Nominal Bulanan (IDR)");
    await categoryAmount.pressSequentially("1500000");
    await categoryAmount.press("Tab");
    await expect(categoryAmount).toHaveValue("1.500.000");
    await addDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(page.getByRole("group", { name: "Listrik & Internet" })).toBeVisible();

    // 4. Edit existing category
    await page.getByRole("button", { name: "Edit Listrik & Internet" }).click();
    const editDialog = page.getByRole("dialog", { name: "Edit Kategori Kebutuhan" });
    await expect(editDialog.getByLabel("Nominal Bulanan (IDR)")).toHaveValue("1.500.000");
    await editDialog.getByLabel("Nama Kategori").fill("Listrik, Air & Internet");
    await editDialog.getByLabel("Nominal Bulanan (IDR)").fill("2000000");
    await editDialog.getByLabel("Nominal Bulanan (IDR)").press("Tab");
    await expect(editDialog.getByLabel("Nominal Bulanan (IDR)")).toHaveValue("2.000.000");
    await editDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(page.getByRole("group", { name: "Listrik, Air & Internet" })).toBeVisible();

    // 5. Record categorized & uncategorized expense via Arus Kas shortcut (single input source)
    await page.getByRole("link", { name: "Catat di Arus Kas" }).click();
    await page.waitForURL("**/finance/cashflow");
    const txDialog = page.getByRole("dialog", { name: "Catat Transaksi Keuangan" });
    await expect(txDialog).toBeVisible();
    await txDialog.getByLabel("Jenis").selectOption("INCOME");
    await expect(txDialog.getByLabel("Kategori Kebutuhan Bulanan")).toHaveCount(0);
    await txDialog.getByLabel("Jenis").selectOption("EXPENSE");
    await expect(txDialog.getByLabel("Kategori Kebutuhan Bulanan")).toBeVisible();
    const txAmount = txDialog.getByLabel("Jumlah (IDR)");
    await txAmount.fill("125.50");
    await expect(txAmount).toHaveValue("125.50");
    await txAmount.press("Tab");
    await expect(txAmount).toHaveValue("125,5");
    await txAmount.fill("");
    await txAmount.pressSequentially("1250000");
    await txAmount.press("Tab");
    await expect(txAmount).toHaveValue("1.250.000");
    await txDialog.getByLabel("Kategori Kebutuhan Bulanan").selectOption({ label: "Kebutuhan Dapur" });
    await txDialog.getByLabel("Keterangan").fill("Belanja bulanan");
    await txDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(txDialog).toBeHidden();

    await page.getByRole("button", { name: "Catat Transaksi" }).click();
    await txDialog.getByLabel("Jumlah (IDR)").fill("250000");
    await txDialog.getByLabel("Keterangan").fill("Parkir & tol");
    await txDialog.getByRole("button", { name: "Simpan" }).click();
    await expect(txDialog).toBeHidden();

    await page.getByRole("navigation", { name: "Tab keuangan" }).getByRole("link", { name: "Kebutuhan Bulanan" }).click();
    await page.waitForURL("**/expenses");
    await expect(page.getByRole("group", { name: "Pengeluaran tanpa kategori" })).toContainText("Rp250.000");
    await expect(page.getByText("Terpakai Rp1.500.000")).toBeVisible();
    await checkNoHorizontalOverflow(390);
    await page.screenshot({ path: shot("expenses-mobile-390-populated.png"), fullPage: true });

    // 6. Delete category requires confirmation
    await page.getByRole("button", { name: "Hapus Listrik, Air & Internet" }).click();
    const deleteDialog = page.getByRole("dialog", { name: "Hapus Kategori Kebutuhan" });
    await expect(deleteDialog).toContainText("Listrik, Air & Internet");
    await deleteDialog.getByRole("button", { name: "Batal" }).click();
    await expect(page.getByRole("group", { name: "Listrik, Air & Internet" })).toBeVisible();

    await page.getByRole("button", { name: "Hapus Listrik, Air & Internet" }).click();
    await deleteDialog.getByRole("button", { name: "Hapus Kategori" }).click();
    await expect(page.getByRole("group", { name: "Listrik, Air & Internet" })).toHaveCount(0);

    // 7. Desktop 1440x900 check
    await page.setViewportSize({ width: 1440, height: 900 });
    await checkNoHorizontalOverflow(1440);
    await page.screenshot({ path: shot("expenses-desktop-1440.png"), fullPage: true });

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await prisma.exchangeRate.deleteMany({ where: { id: rateId } });
    await prisma.user.deleteMany({ where: { id: owner.id } });
  }
});
