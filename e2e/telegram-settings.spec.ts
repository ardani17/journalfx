import { randomInt, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { createPrismaClient } from "../prisma/client";
import { SESSION_COOKIE, signSession } from "../src/lib/session";

const prisma = createPrismaClient();

test.afterAll(() => prisma.$disconnect());

test("preserves the verified Telegram connection and saves reminder settings", async ({ page, baseURL }, testInfo) => {
  const endpoint = "/api/notifications/channels";
  const chatId = String(randomInt(100_000_000, 2_147_483_646));
  const user = await prisma.user.create({
    data: {
      googleSubject: randomUUID(), email: "telegram-settings@example.test", name: "Telegram QA",
      timezone: "Asia/Makassar",
      projects: { create: { name: "Telegram QA", initialCapital: 200 } },
      notificationChannel: { create: { telegramChatId: chatId } },
    },
  });
  try {
    await page.route(`**${endpoint}`, async (route) => {
      if (route.request().method() === "POST") {
        expect(route.request().postData()).toBeNull();
        await route.fulfill({ json: { ok: true, data: { delivered: true, suppressed: null } } });
      } else if (route.request().method() === "GET") {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({ response, json: { ...body, data: { ...body.data, telegramAvailable: true } } });
      } else {
        await route.continue();
      }
    });
    await page.context().addCookies([{
      url: baseURL!, name: SESSION_COOKIE, httpOnly: true,
      value: await signSession({ sub: user.id, email: user.email, name: user.name }),
    }]);
    await page.goto("/settings");
    const entered = page.getByLabel("Chat ID Telegram", { exact: true });
    const send = page.getByRole("button", { name: "Kirim Tes" });
    await expect(entered).toHaveValue(chatId);
    await expect(page.getByText("Terhubung", { exact: true })).toBeVisible();
    await entered.fill(String(Number(chatId) + 1));
    await expect(page.getByText(`Chat ID aktif ${chatId}`)).toBeVisible();
    await expect(send).toBeEnabled();
    await expect(page.getByRole("button", { name: "Hubungkan Telegram" })).toBeEnabled();
    await entered.clear();
    await expect(page.getByText("Terhubung", { exact: true })).toBeVisible();
    await send.click();
    await expect(page.getByText("Pesan tes terkirim ke Telegram.")).toBeVisible();

    const enabled = page.getByRole("checkbox", { name: "Aktifkan pengingat jurnal dan tugas" });
    const morning = page.getByLabel("Pagi", { exact: true });
    const noon = page.getByLabel("Siang", { exact: true });
    const night = page.getByLabel("Malam", { exact: true });
    await expect(page.getByText(/Jam mengikuti zona waktu profil \(Asia\/Makassar\)/)).toBeVisible();
    await expect(enabled).not.toBeChecked();
    await expect(morning).toHaveValue("08:00");
    await expect(noon).toHaveValue("12:00");
    await expect(night).toHaveValue("20:00");
    await enabled.check();
    await morning.fill("07:30");
    await noon.fill("12:15");
    await night.fill("20:45");
    await page.getByRole("button", { name: "Simpan Pengaturan" }).click();
    await expect(page.getByText("Pengaturan notifikasi tersimpan.")).toBeVisible();
    await page.reload();
    await expect(enabled).toBeChecked();
    await expect(morning).toHaveValue("07:30");
    await expect(noon).toHaveValue("12:15");
    await expect(night).toHaveValue("20:45");

    for (const schedule of [
      { reminderMorning: "07:00" },
      { reminderMorning: "07:00", reminderNoon: "12:00", reminderNight: "24:00" },
      { reminderMorning: "12:00", reminderNoon: "12:00", reminderNight: "20:00" },
      { reminderMorning: "13:00", reminderNoon: "12:00", reminderNight: "20:00" },
      { timezone: "UTC" },
      { quietStartHour: null },
      { quietStartHour: "" },
      { quietEndHour: false },
    ]) {
      expect((await page.request.put(endpoint, { data: schedule })).status()).toBe(400);
    }
    const save = async (tab: Page, data: object) => {
      const response = tab.waitForResponse((res) => res.url().endsWith(endpoint) && res.request().method() === "PUT");
      await tab.getByRole("button", { name: "Simpan Pengaturan" }).click();
      const result = await response;
      expect(result.status()).toBe(200);
      expect(result.request().postDataJSON()).toEqual(data);
    };
    const stale = await page.context().newPage();
    await stale.goto("/settings");
    await expect(stale.getByRole("checkbox", { name: "Aktifkan pengingat jurnal dan tugas" })).toBeChecked();
    await enabled.uncheck();
    await morning.fill("07:15");
    const previousSchedule = { reminderMorning: "07:30", reminderNoon: "12:15", reminderNight: "20:45" };
    await save(page, { ...previousSchedule, reminderEnabled: false, reminderMorning: "07:15", expectedSchedule: previousSchedule });
    await expect(page.getByText("Pengaturan notifikasi tersimpan.")).toBeVisible();
    await stale.getByLabel("Jam Tenang Mulai", { exact: true }).fill("21");
    await save(stale, { quietStartHour: 21 });
    await expect(stale.getByRole("checkbox", { name: "Aktifkan pengingat jurnal dan tugas" })).not.toBeChecked();
    await expect(stale.getByLabel("Pagi", { exact: true })).toHaveValue("07:15");
    await stale.close();

    await enabled.check();
    await save(page, { reminderEnabled: true });
    await expect(page.getByText("Pengaturan notifikasi tersimpan.")).toBeVisible();
    const baseline = { ...previousSchedule, reminderMorning: "07:15" };
    const newer = { ...baseline, reminderNoon: "12:30" };
    await expect(await page.request.put(endpoint, { data: newer })).toBeOK();
    await morning.fill("07:20");
    await page.getByRole("button", { name: "Simpan Pengaturan" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Jadwal pengingat telah berubah." })).toBeVisible();
    await enabled.uncheck();
    await save(page, { ...baseline, reminderEnabled: false, reminderMorning: "07:20", expectedSchedule: baseline });
    await expect(page.getByRole("status").filter({ hasText: "jadwal telah berubah" })).toBeVisible();
    await expect(noon).toHaveValue("12:30");
    await expect(morning).toHaveValue("07:15");
    await enabled.check();
    await save(page, { reminderEnabled: true });
    await expect(page.getByText("Pengaturan notifikasi tersimpan.")).toBeVisible();
    await morning.clear();
    await enabled.uncheck();
    await save(page, { reminderEnabled: false });
    const partialSave = page.getByRole("status").filter({ hasText: "Penonaktifan tersimpan." });
    await expect(partialSave).toBeVisible();
    await expect(morning).toHaveValue("07:15");

    await morning.fill("13:00");
    await page.getByRole("checkbox", { name: "Aktifkan notifikasi Telegram" }).uncheck();
    await save(page, { isActive: false });
    await expect(partialSave).toBeVisible();
    await expect(morning).toHaveValue("07:15");
    const config = await page.request.get(endpoint);
    await expect(config).toBeOK();
    expect(await config.json()).toMatchObject({ ok: true, data: {
      telegramChatId: chatId, isActive: false, quietStartHour: 21, quietEndHour: 7, timezone: "Asia/Makassar",
      reminderEnabled: false, reminderMorning: "07:15", reminderNoon: "12:30", reminderNight: "20:45",
    } });
    await page.screenshot({ path: testInfo.outputPath("telegram-verified-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await entered.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("telegram-verified-mobile.png") });
    expect(await prisma.notificationChannel.findUnique({ where: { userId: user.id } }))
      .toMatchObject({ telegramChatId: chatId });
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});
