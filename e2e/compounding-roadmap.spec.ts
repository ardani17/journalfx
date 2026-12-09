import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../prisma/client";
import { SESSION_COOKIE, signSession } from "../src/lib/session";
import { describeProjection } from "../src/lib/finance/compounding";
import { goalPathCount, goalPlanSchema, simulateGoalCompounding, type GoalPlan } from "../src/lib/finance/goal-compounding";
import { formatGoalDuration } from "../src/lib/finance/goal-duration";
import { fmtNum, fmtUSD } from "../src/lib/money";
import { fmtDateTimeID, zonedPeriod } from "../src/lib/dates";
import { monteCarloEquityStorageKey } from "../src/lib/finance/trading-capital";

const prisma = createPrismaClient();
test.afterAll(() => prisma.$disconnect());

async function planningFixture() {
  return prisma.$transaction(async (tx) => {
    const fixture = randomUUID();
    const [owner, other] = await Promise.all(["owner", "other"].map((role) => tx.user.create({
      data: { googleSubject: `roadmap-${role}-${fixture}`, email: `${role}-${fixture}@example.test`, name: role, timezone: "Asia/Jakarta" },
    })));
    const [project, otherProject, foreignProject] = await Promise.all([
      tx.project.create({ data: { userId: owner!.id, name: "Project utama", initialCapital: 200 } }),
      tx.project.create({ data: { userId: owner!.id, name: "Project lain", initialCapital: 200, isDefault: false } }),
      tx.project.create({ data: { userId: other!.id, name: "Project pengguna lain", initialCapital: 200 } }),
    ]);
    const [account, extraAccount] = await Promise.all([
      tx.tradingAccount.create({ data: { userId: owner!.id, projectId: project.id, name: "Saldo aktual" } }),
      tx.tradingAccount.create({ data: { userId: owner!.id, projectId: otherProject.id, name: "Di luar project aktif" } }),
    ]);
    await tx.accountTransaction.createMany({
      data: [
        { userId: owner!.id, accountId: account.id, type: "DEPOSIT", amount: 600, occurredAt: new Date("2025-01-01T20:00:00Z") },
        { userId: owner!.id, accountId: account.id, type: "WITHDRAWAL", amount: -250, occurredAt: new Date("2025-01-03T05:00:00Z") },
        { userId: owner!.id, accountId: extraAccount.id, type: "DEPOSIT", amount: 2500, occurredAt: new Date("2025-01-01T05:00:00Z") },
      ],
    });
    const values = {
      initialCapital: 200, targetAmount: 550.25, returnPerCycle: 25.1234,
      frequency: "MONTHLY" as const, wdMode: "FIXED" as const, fixedWdAmount: 5.75, costPerCycle: 1.25,
      deposits: { "01": 100 }, stressReturns: { "2.0": 15 },
    };
    const [saved, elsewhere, foreign, immediate] = await Promise.all([
      tx.compoundingScenario.create({ data: { ...values, userId: owner!.id, projectId: project.id, name: "Skenario lama" } }),
      tx.compoundingScenario.create({ data: { ...values, userId: owner!.id, projectId: otherProject.id, name: "Skenario project lain" } }),
      tx.compoundingScenario.create({ data: { ...values, userId: other!.id, projectId: foreignProject.id, name: "Skenario privat" } }),
      tx.compoundingScenario.create({
        data: { ...values, targetAmount: 200, userId: owner!.id, projectId: project.id, name: "Sudah tercapai" },
      }),
    ]);
    return { owner: owner!, other: other!, project, saved, elsewhere, foreign, immediate, values };
  });
}

test("estimates capital from the active budget and prefills Monte Carlo", async ({ page, baseURL }, testInfo) => {
  const { owner, other } = await planningFixture();
  const rateId = `fixture-capital-${randomUUID()}`;
  try {
    const { start, end } = zonedPeriod("MONTHLY", new Date(), owner.timezone);
    await prisma.budget.create({
      data: {
        userId: owner.id, periodStart: start, periodEnd: end,
        categories: { create: { userId: owner.id, name: "Kebutuhan uji", plannedAmount: 5_000_000 } },
      },
    });
    await prisma.exchangeRate.create({ data: { id: rateId, pair: "USDIDR", source: "bi-jisdor", rate: 16_000, at: new Date() } });
    await page.context().addCookies([{
      url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
      value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
    }]);
    await page.goto("/expenses");
    const month = start.toLocaleDateString("id-ID", { month: "long", year: "numeric", timeZone: owner.timezone });
    await expect(page.getByText(`Periode: ${month}`, { exact: true })).toBeVisible();
    await expect(page.getByLabel("Target dana bulanan (IDR)")).toHaveValue("5.000.000");
    await page.getByLabel("Imbal hasil bersih per bulan (%)").fill("5");
    await page.getByLabel("Porsi laba untuk kebutuhan (%)").fill("50");
    await expect(page.getByText("Rp200.000.000", { exact: false })).toBeVisible();
    await page.getByLabel("Target dana bulanan (IDR)").fill("2.500.000");
    await expect(page.getByText("Rp100.000.000", { exact: false })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("capital-estimate-desktop.png") });
    const jump = page.getByRole("link", { name: "Uji di Monte Carlo" });
    const goal = page.getByRole("region", { name: "Simulasi target dan risiko" });
    const equity = goal.getByLabel("Modal awal (USD)", { exact: true });
    const href = await jump.getAttribute("href", { timeout: 3000 }).catch(() => null);
    const storageKey = monteCarloEquityStorageKey(owner!.id);
    if (href) {
      expect(href).toBe("/simulator#monte-carlo");
      await jump.click();
      await expect(equity).not.toHaveValue("200");
    } else {
      await expect(page.getByText("Kurs USD diperlukan untuk mengisi modal awal Monte Carlo.")).toBeVisible();
      await page.evaluate(([key, amount]) => sessionStorage.setItem(key!, amount!), [storageKey, "6250.25"]);
      await page.goto("/simulator#monte-carlo");
      await expect(equity).toHaveValue("6.250,25");
    }
    await expect(page).toHaveURL(/\/simulator#monte-carlo$/);
    const transferred = await equity.inputValue();
    await goal.getByRole("button", { name: "Simulasi ulang" }).click();
    await expect(equity).toHaveValue(transferred);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), storageKey)).toBeNull();
    if (href) {
      const estimate = page.locator("#goal-capital-fx");
      await expect(estimate).toHaveText(/^≈ Rp [\d.]+$/);
      await equity.fill("1.250,75");
      await expect(estimate).toHaveText(/^≈ Rp [\d.]+$/);
      const preview = await estimate.innerText();
      await equity.fill("250,75");
      await expect(estimate).not.toHaveText(preview);
      await equity.fill("");
      await expect(estimate).toHaveCount(0);
      await equity.fill("tidak valid");
      await expect(estimate).toHaveCount(0);
      await equity.fill(transferred);
      await goal.getByLabel("Tipe biaya").selectOption("FIXED");
      await expect(goal.getByLabel("Biaya per trade (USD)", { exact: true })).toHaveAccessibleDescription("≈ Rp 0");
      const withdrawalMode = goal.getByLabel("Jenis penarikan");
      await expect(goal.getByLabel("Nominal WD tetap (USD)", { exact: true })).toHaveCount(0);
      await withdrawalMode.selectOption("FIXED");
      await expect(goal.getByLabel("Nominal WD tetap (USD)", { exact: true })).toHaveAccessibleDescription("≈ Rp 0");
      await goal.getByLabel("Jadwal penarikan").selectOption("NONE");
      await expect(page.locator("#goal-withdrawalAmount-fx")).toHaveCount(0);
    }
    await page.reload();
    await expect(equity).toHaveValue("200");
    await expect(goal.getByRole("heading", { name: "Konfigurasi simulasi" })).toBeVisible();
  } finally {
    await prisma.exchangeRate.deleteMany({ where: { id: rateId } });
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
  }
});

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test.describe(viewport.name, () => {
    test.use({ isMobile: viewport.name === "mobile", hasTouch: viewport.name === "mobile" });

    test("uses the target simulator controls, chart, history, and CSV", async ({ page, baseURL }, testInfo) => {
      const { owner, other } = await planningFixture();
      try {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.context().addCookies([{
          url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
          value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
        }]);
        await page.goto("/simulator");
        const goal = page.getByRole("region", { name: "Simulasi target dan risiko" });
        await expect(goal.getByRole("heading", { name: /Proyeksi ekuitas/ })).toBeVisible();
        const ratioHelp = goal.locator("summary").filter({ hasText: "untuk Rasio imbal hasil terhadap risiko" });
        const frequencyHelp = goal.locator("summary").filter({ hasText: "untuk Trade per hari" });
        const ratioExample = goal.getByText(/Isi 2 untuk rasio 1:2/);
        const frequencyExample = goal.getByText(/30 trade setara 10 hari trading/);
        await expect(goal.locator("details[open]")).toHaveCount(0);
        await expect(ratioHelp.getByText("Lihat penjelasan", { exact: true })).toBeVisible();
        await expect(ratioExample).toBeHidden();
        await ratioHelp.press("Enter");
        await expect(ratioExample).toBeVisible();
        await expect(ratioHelp.getByText("Sembunyikan penjelasan", { exact: true })).toBeVisible();
        await expect(frequencyExample).toBeHidden();
        await frequencyHelp.click();
        await expect(frequencyExample).toBeVisible();
        await ratioHelp.click();
        await expect(ratioExample).toBeHidden();
        await expect(frequencyExample).toBeVisible();
        await frequencyHelp.click();

        const capital = goal.getByLabel("Modal awal (USD)", { exact: true });
        await expect(capital).toHaveValue("200");
        await goal.getByRole("button", { name: /Konservatif/ }).click();
        await expect(capital).toHaveValue("500");
        await goal.getByRole("button", { name: "IDR (Rp)", exact: true }).click();
        await goal.getByLabel("Kurs 1 USD ke IDR").fill("16.000");
        await goal.getByLabel("Kurs 1 USD ke IDR").press("Enter");
        await expect(goal.getByLabel("Modal awal (IDR)")).toHaveValue("8.000.000");
        await goal.getByRole("button", { name: "USD ($)", exact: true }).click();
        await expect(capital).toHaveValue("500");
        await goal.getByRole("button", { name: /Crypto/ }).click();
        await expect(goal.getByRole("button", { name: /Crypto/ })).toHaveAttribute("aria-pressed", "true");
        const target = goal.getByLabel("Target saldo (USD)");
        await target.fill("700");
        const tp = goal.getByLabel("Peluang TP (%)", { exact: true });
        await tp.fill("101");
        await expect(tp).toHaveAccessibleDescription("Masukkan angka 0–100.");
        await tp.fill("100");
        await goal.getByLabel("Jadwal penarikan").selectOption("DAILY");
        await goal.getByLabel("Saldo minimum untuk WD (USD)").fill("0");
        await expect(goal.getByRole("heading", { name: /Target .* tercapai pada trade/ })).toBeVisible();
        await expect(goal.getByText("150/150 jalur · Ruin 0,0%")).toBeVisible();

        await goal.getByRole("button", { name: "WD", exact: true }).click();
        await expect(goal.getByRole("table", { name: "Riwayat per trade" }).getByRole("cell", { name: /^#2\s*Bln 1$/ })).toBeVisible();
        await goal.getByRole("searchbox", { name: "Cari nomor trade" }).fill("99999");
        await expect(goal.getByText("Tidak ada hasil yang cocok.")).toBeVisible();
        await goal.getByRole("button", { name: "Rekap Bulanan" }).click();
        await expect(goal.getByRole("table", { name: "Rekap bulanan" })).toBeVisible();
        const downloadEvent = page.waitForEvent("download");
        await goal.getByRole("button", { name: "Ekspor semua trade ke CSV" }).click();
        const download = await downloadEvent;
        expect(download.suggestedFilename()).toBe("simulasi-compounding-usd.csv");
        const csvPath = testInfo.outputPath("simulasi-compounding-usd.csv");
        await download.saveAs(csvPath);
        const csv = await readFile(csvPath, "utf8");
        expect(csv).toContain("Akumulasi WD");
        expect(csv).toMatch(/\r\n2,1,1,WIN,.*?,USD/);

        const be = goal.getByRole("checkbox", { name: "Break Even", exact: true });
        const slPlus = goal.getByRole("checkbox", { name: "SL+", exact: true });
        const table = goal.getByRole("table", { name: "Riwayat per trade" });
        await expect(be).not.toBeChecked();
        await expect(slPlus).not.toBeChecked();
        await goal.getByLabel("Maks. jumlah trade", { exact: true }).fill("2");
        await tp.fill("0");
        await be.check();
        const beRate = goal.getByLabel("Break Even (% trade non-TP)", { exact: true });
        const slPlusRate = goal.getByLabel("SL+ (% trade non-TP)", { exact: true });
        const slPlusR = goal.getByLabel("Laba terkunci SL+ (R)", { exact: true });
        const exportCsv = goal.getByRole("button", { name: "Ekspor semua trade ke CSV" });
        await beRate.fill("33,333333333333334");
        await expect(beRate).toHaveAccessibleDescription(/maksimal 4 angka desimal/);
        await beRate.fill("100");
        await goal.getByRole("button", { name: "Per Trade", exact: true }).click();
        const filters = goal.getByRole("group", { name: "Filter hasil trade" });
        await filters.getByRole("button", { name: "BE", exact: true }).click();
        await expect(table.getByRole("cell", { name: "BE", exact: true })).toHaveCount(2);
        await target.fill("");
        await slPlus.check();
        await expect(beRate).toHaveAccessibleDescription(/tidak boleh melebihi 100%/);
        await expect(slPlusRate).toHaveAccessibleDescription(/tidak boleh melebihi 100%/);
        await expect(exportCsv).toBeDisabled();
        await expect(goal.getByRole("button", { name: "Terapkan ke Roadmap" })).toBeDisabled();
        await target.fill("700");
        await be.uncheck();
        await expect(slPlusR).toHaveValue("0,5");
        await slPlus.uncheck();
        await goal.getByLabel("Rasio imbal hasil terhadap risiko", { exact: true }).fill("0,25");
        await slPlus.check();
        await expect(slPlusR).toHaveValue("0,125");
        await expect(slPlusR).toHaveAccessibleDescription(/1R = risiko per trade/);
        await slPlusRate.fill("100");
        await expect(filters.getByRole("button", { name: "SL+", exact: true })).toBeVisible();
        await filters.getByRole("button", { name: "SL+", exact: true }).click();
        await expect(table.getByRole("cell", { name: "SL+", exact: true })).toHaveCount(2);
        const plusDownloadEvent = page.waitForEvent("download");
        await exportCsv.click();
        const plusCsvPath = testInfo.outputPath("simulasi-sl-plus.csv");
        await (await plusDownloadEvent).saveAs(plusCsvPath);
        expect(await readFile(plusCsvPath, "utf8")).toMatch(/\r\n1,1,1,SL\+,.*?,USD/);
        await slPlus.uncheck();
        await expect(filters.getByRole("button", { name: "Semua", exact: true })).toHaveAttribute("aria-pressed", "true");
        await expect(table.getByRole("cell", { name: "SL", exact: true })).toHaveCount(2);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: testInfo.outputPath("goal-compounding.png"), fullPage: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      } finally {
        await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
      }
    });

    test("shows only the target simulator and redirects legacy links", async ({ page, baseURL }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const { owner, other, saved } = await planningFixture();
      try {
        await page.context().addCookies([{
          url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
          value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
        }]);
        await page.goto("/simulator");
        const heading = page.getByRole("heading", { name: "Simulasi Compounding", exact: true });
        await expect(heading).toBeVisible();
        await expect(page).toHaveTitle(/Simulasi Compounding · Horizon Journal/);
        await expect(page.getByText("Eksplorasi win/loss", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Rencana tersimpan dan Monte Carlo lanjutan", { exact: true })).toHaveCount(0);
        const navigation = viewport.name === "mobile" ? "Navigasi bawah" : "Navigasi utama";
        const navLabel = viewport.name === "mobile" ? "Compounding" : "Simulasi Compounding";
        await expect(page.getByRole("navigation", { name: navigation }).getByRole("link", { name: navLabel, exact: true }))
          .toHaveAttribute("href", "/simulator");

        for (const query of ["?mode=pemajemukan", "?mode=lanjutan"]) {
          await page.goto("/simulator" + query);
          await expect(page).toHaveURL(/\/simulator$/);
          await expect(heading).toBeVisible();
        }
        await page.goto("/simulator?scenarioId=" + saved.id + "#rencana-tersimpan");
        await expect(page).toHaveURL(/\/simulator#monte-carlo$/);
        await expect(heading).toBeVisible();
      } finally {
        await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
      }
    });

    test("keeps saved Monte Carlo scenarios selectable after switching", async ({ page, baseURL }) => {
      const { owner, other, project, saved, elsewhere, foreign } = await planningFixture();
      try {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.context().addCookies([{
          url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
          value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
        }]);
        await page.goto("/roadmap");
        await page.getByRole("link", { name: "Buka Simulasi Compounding", exact: true }).click();
        const apply = page.getByRole("button", { name: "Terapkan ke Roadmap" });
        await page.getByRole("button", { name: "IDR (Rp)", exact: true }).click();
        const rate = page.getByLabel("Kurs 1 USD ke IDR", { exact: true });
        await expect(apply).toBeEnabled();
        await rate.fill("20.000");
        await expect(apply).toBeDisabled();
        await expect(page.getByRole("button", { name: "Ekspor semua trade ke CSV" })).toBeDisabled();
        await rate.press("Tab");
        const target = page.getByLabel("Target saldo (IDR)", { exact: true });
        await target.fill("");
        await expect(apply).toBeDisabled();
        await target.fill("11.005.100");
        await page.getByLabel("Risiko per trade (%)", { exact: true }).fill("9");
        await expect(apply).toBeEnabled();
        const readProject = () => prisma.project.findUniqueOrThrow({ where: { id: project.id } });
        const readActive = () => prisma.project.findUniqueOrThrow({
          where: { id: project.id }, include: { activeGoalScenario: true },
        }).then(({ activeGoalScenario }) => activeGoalScenario);
        expect((await readProject()).activeGoalScenarioId).toBeNull();

        await page.route("**/api/roadmap", (route) => route.fulfill({
          status: 500, json: { ok: false, error: "Gagal menyimpan rencana uji" },
        }));
        await apply.click();
        await expect(page.getByRole("alert").filter({ hasText: "Gagal menyimpan rencana uji" })).toBeVisible();
        await expect(target).toHaveValue("11.005.100");
        await page.unroute("**/api/roadmap");

        const request = page.waitForRequest((candidate) => candidate.url().endsWith("/api/roadmap") && candidate.method() === "PATCH");
        await apply.click();
        const { goalPlan } = (await request).postDataJSON() as { goalPlan: GoalPlan };
        const { input, seed } = goalPlan;
        expect(input.target).toBe(550.255);
        expect(input.risk).toBe(9);
        await expect(page).toHaveURL(/\/roadmap$/);
        const first = (await readActive())!;
        expect(first.plan).toEqual(goalPlan);
        expect(first.firstAppliedAt).toBeInstanceOf(Date);
        expect(input).not.toHaveProperty("breakEvenRate");
        expect(input).not.toHaveProperty("slPlus");
        expect((await page.request.patch("/api/roadmap", { headers: { "x-roadmap-account": owner.id }, data: { goalPlan: { input, seed: -1 } } })).status()).toBe(400);
        expect((await page.request.patch("/api/roadmap", { headers: { "x-roadmap-account": owner.id }, data: { scenarioId: "x".repeat(4096) } })).status()).toBe(413);
        expect((await page.request.patch("/api/roadmap", {
          headers: { "x-roadmap-account": other.id }, data: { scenarioId: null },
        })).status()).toBe(409);
        expect((await readProject()).activeGoalScenarioId).toBe(first.id);
        for (const { projectId } of [elsewhere, foreign]) {
          const privateGoal = await prisma.roadmapGoalScenario.create({ data: { projectId, plan: goalPlan } });
          const denied = await page.request.patch("/api/roadmap", { headers: { "x-roadmap-account": owner.id }, data: { goalScenarioId: privateGoal.id } });
          expect(denied.status()).toBe(404);
        }

        const select = page.getByLabel("Skenario Compounding");
        const choose = page.getByRole("button", { name: "Terapkan", exact: true });
        const simulator = page.getByRole("link", { name: "Buka Simulasi Compounding", exact: true });
        const targetLabel = fmtUSD(input.target, { exact: true });
        const label = `Target ${targetLabel} · ${fmtDateTimeID(first.firstAppliedAt!, owner.timezone)}`;
        const activeLabel = page.getByText(label, { exact: true }).filter({ visible: true });
        const result = simulateGoalCompounding(input, seed);
        const chance = `${fmtNum(100 * result.reachedCount / goalPathCount, 1)}%`;
        const details = page.getByRole("heading", { name: "Estimasi Proyek" }).locator("../..");
        const milestones = page.getByRole("table", { name: "Tonggak Pencapaian" });
        const last = milestones.getByRole("row").last();
        const mainEstimate = result.main.status === "target"
          ? `${fmtNum(result.main.trade, 0)} trade · ${formatGoalDuration(result.main.trade, input)}`
          : "Belum tercapai di jalur utama";
        const projectedChance = details.getByText(`${chance} · ${result.reachedCount}/${goalPathCount} jalur`, { exact: true });
        await expect(projectedChance).toBeVisible();
        await expect(activeLabel).toBeVisible();
        await page.reload();
        await expect(projectedChance).toBeVisible();
        await expect(select).toHaveValue(`goal:${first.id}`);
        await expect(last).toContainText(mainEstimate);
        await expect(last).toContainText("2 Jan 2025");
        await expect(page.getByText(`$350,00 / ${targetLabel}`, { exact: true })).toBeVisible();
        await expect(details.getByText("Rasio risiko terhadap imbal hasil", { exact: true })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

        await simulator.click();
        const targetUsd = page.getByLabel("Target saldo (USD)", { exact: true });
        await expect(targetUsd).toHaveValue("550,255");
        const success = page.getByText("Peluang sukses", { exact: true }).locator("../..");
        await expect(success.getByText(chance, { exact: true })).toBeVisible();
        await expect(page.getByText(`Saldo akhir ${fmtUSD(result.main.balance)}`, { exact: false })).toBeVisible();
        await page.getByRole("button", { name: "Simulasi ulang" }).click();
        await targetUsd.fill("725");
        await page.getByRole("checkbox", { name: "Break Even", exact: true }).check();
        await page.getByRole("checkbox", { name: "SL+", exact: true }).check();
        await page.getByLabel("Laba terkunci SL+ (R)", { exact: true }).fill("0,25");
        await expect(apply).toBeEnabled();
        expect(await readActive()).toEqual(first);
        await apply.click();
        await expect(page).toHaveURL(/\/roadmap$/);
        const second = (await readActive())!;
        expect(second.id).not.toBe(first.id);
        expect(second.plan).toMatchObject({ input: { target: 725, breakEvenRate: 20, slPlus: { rate: 10, r: 0.25 } } });
        await expect(details.getByText("Break Even", { exact: true })).toBeVisible();
        await simulator.click();
        await expect(page.getByRole("checkbox", { name: "Break Even", exact: true })).toBeChecked();
        await expect(page.getByRole("checkbox", { name: "SL+", exact: true })).toBeChecked();
        await expect(page.getByLabel("Laba terkunci SL+ (R)", { exact: true })).toHaveValue("0,25");
        const restoredPlan = goalPlanSchema.parse(second.plan);
        const restoredResult = simulateGoalCompounding(restoredPlan.input, restoredPlan.seed);
        await expect(page.getByText(`Saldo akhir ${fmtUSD(restoredResult.main.balance)}`, { exact: false })).toBeVisible();
        await expect(apply).toBeEnabled();
        await apply.click();
        await expect(page).toHaveURL(/\/roadmap$/);
        expect((await readActive())?.id).toBe(second.id);
        const goalOptions = select.locator('optgroup[label="Simulasi Monte Carlo"] option');
        await expect(goalOptions).toHaveCount(2);
        await expect(goalOptions.first()).toHaveAttribute("value", `goal:${second.id}`);
        await expect(goalOptions.last()).toHaveText(label);

        await select.selectOption("");
        await choose.click();
        await expect(page.getByText("Pengaturan project", { exact: true })).toBeVisible();
        await expect(goalOptions).toHaveCount(2);
        await select.selectOption(saved.id);
        await choose.click();
        await expect(page.getByText(saved.name, { exact: true }).filter({ visible: true })).toBeVisible();
        await expect(page.getByRole("table", { name: "Riwayat Pencapaian" }).getByRole("row", { name: /550,255/ })).toContainText("2 Jan 2025");
        const updated = await readProject();
        expect(updated.activeScenarioId).toBe(saved.id);
        expect(updated.activeGoalScenarioId).toBeNull();
        await select.selectOption(`goal:${first.id}`);
        await choose.click();
        await expect(activeLabel).toBeVisible();
        await expect(projectedChance).toBeVisible();
        await expect(last).toContainText(mainEstimate);

        const reapplied = await page.request.patch("/api/roadmap", { headers: { "x-roadmap-account": owner.id }, data: { goalPlan } });
        expect(reapplied.ok()).toBe(true);
        expect((await reapplied.json()).data.activeGoalScenarioId).toBe(first.id);
        expect(await readActive()).toEqual(first);
        expect(await prisma.roadmapGoalScenario.count({ where: { projectId: project.id } })).toBe(2);
        const hit = await prisma.roadmapMilestoneAchievement.findUniqueOrThrow({
          where: { projectId_amount: { projectId: project.id, amount: input.target } },
        });
        expect(hit.amount.toString()).toBe("550.255");

        await prisma.roadmapGoalScenario.createMany({ data: Array.from({ length: 98 }, (_, i) => ({
          projectId: project.id, plan: { input, seed: (seed + i + 1) >>> 0 },
        })) });
        const headers = { "x-roadmap-account": owner.id };
        const capped = await page.request.patch("/api/roadmap", {
          headers, data: { goalPlan: { input: { ...input, target: 999 }, seed } },
        });
        expect(capped.status()).toBe(409);
        expect((await page.request.patch("/api/roadmap", { headers, data: { goalPlan } })).ok()).toBe(true);
        expect((await readProject()).activeGoalScenarioId).toBe(first.id);
      } finally {
        await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
      }
    });

    test(`uses saved compounding scenarios in Roadmap on ${viewport.name}`, async ({ page, baseURL }) => {
      const { owner, other, project, saved, elsewhere, foreign, immediate, values } = await planningFixture();
      try {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.context().addCookies([{
          url: baseURL!, name: SESSION_COOKIE, value: await signSession({ sub: owner.id, email: owner.email, name: owner.name }),
          httpOnly: true,
        }]);
        const runEndpoint = "/api/simulator/run";
        const newInput = { initialCapital: 200, targetAmount: 1_000_000, returnPerCycle: 0, costPerCycle: 0 };
        const run = await page.request.post(runEndpoint, { data: newInput });
        expect(run.ok()).toBe(true);
        const simulation = (await run.json()).data;
        const created = await page.request.post("/api/scenarios", { data: { ...newInput, name: "Uji skenario baru" } });
        expect(created.status()).toBe(201);
        const { scenario, summary } = (await created.json()).data;
        expect(summary).toEqual({ cyclesCount: simulation.cyclesCount, reached: simulation.reached });

        const savedRun = await page.request.post(`/api/scenarios/${saved.id}/run`);
        expect(savedRun.ok()).toBe(true);
        const savedSimulation = (await savedRun.json()).data;
        expect(savedSimulation.totalDeposits).toBe("100");
        expect(savedSimulation.firstCycles[1].returnPct).toBe("15");
        const direct = await page.request.post(runEndpoint, { data: values });
        expect(direct.ok()).toBe(true);
        expect((await direct.json()).data).toEqual(savedSimulation);
        const estimate = describeProjection(savedSimulation, saved.frequency);
        expect((await prisma.compoundingScenario.findUniqueOrThrow({ where: { id: saved.id } })).updatedAt).toEqual(saved.updatedAt);

        expect((await page.request.post(`/api/scenarios/${foreign.id}/run`)).status()).toBe(404);
        for (const id of [foreign.id, elsewhere.id]) {
          expect((await page.request.patch("/api/roadmap", { headers: { "x-roadmap-account": owner.id }, data: { scenarioId: id } })).status()).toBe(404);
        }

        await page.goto("/roadmap");
        const select = page.getByLabel("Skenario Compounding");
        const simulator = page.getByRole("link", { name: "Buka Simulasi Compounding", exact: true });
        await expect(simulator).toHaveAttribute("href", "/simulator");
        const apply = page.getByRole("button", { name: "Terapkan", exact: true });
        const milestones = page.getByRole("table", { name: "Tonggak Pencapaian" });
        const history = page.getByRole("table", { name: "Riwayat Pencapaian" });
        await expect(select).toHaveValue("");
        await expect(page.getByText("Pengaturan project", { exact: true })).toBeVisible();
        await expect(select.locator("option", { hasText: "Skenario project lain" })).toHaveCount(0);
        await select.selectOption(saved.id);
        await apply.click();
        await expect(page.getByText("Skenario lama", { exact: true }).filter({ visible: true })).toBeVisible();
        await expect(simulator).toHaveAttribute("href", "/simulator");
        await page.reload();
        await expect(select).toHaveValue(saved.id);
        await expect(page.getByText(estimate, { exact: true })).toBeVisible();
        const details = page.getByRole("heading", { name: "Estimasi Proyek" }).locator("../..");
        for (const value of ["$550,25", "$200,00", "25,1234%", "Bulanan", "Nominal tetap · $5,75 / siklus", "$1,25"]) {
          await expect(details.getByText(value, { exact: true })).toBeVisible();
        }
        await expect(page.getByText("$350,00 / $550,25", { exact: true })).toBeVisible();
        await expect(milestones.getByRole("row").last()).toContainText("$550,25");
        await expect(milestones.getByRole("row").last()).toContainText("2 Jan 2025");
        await expect(history.getByRole("row", { name: /550,25/ })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

        await select.selectOption(scenario.id);
        await apply.click();
        await expect(page.getByText("Target belum tercapai dalam 2000 minggu", { exact: true })).toBeVisible();
        await expect(history.getByRole("row", { name: /550,25/ })).toBeVisible();
        await select.selectOption("");
        await apply.click();
        await expect(page.getByText("Pengaturan project", { exact: true })).toBeVisible();
        await select.selectOption(immediate.id);
        await apply.click();
        await expect(page.getByText("Target sudah tercapai sejak awal", { exact: true })).toBeVisible();
        await expect(milestones.getByRole("row").last()).toContainText("Sejak awal");

        expect((await page.request.delete(`/api/scenarios/${immediate.id}`)).ok()).toBe(true);
        await page.reload();
        await expect(select).toHaveValue("");
        await expect(history.getByRole("row", { name: /550,25/ })).toBeVisible();
        const achievement = await prisma.roadmapMilestoneAchievement.findUnique({
          where: { projectId_amount: { projectId: project.id, amount: 550.25 } },
        });
        expect(achievement?.achievedAt.toISOString()).toBe("2025-01-01T20:00:00.000Z");
      } finally {
        await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
      }
    });
  });
}
