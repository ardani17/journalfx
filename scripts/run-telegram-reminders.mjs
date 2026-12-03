try {
  const secret = process.env.TELEGRAM_REMINDER_SECRET?.trim();
  if (!secret || secret.length < 32) throw new Error();
  const response = await fetch("http://127.0.0.1:3000/api/internal/telegram/reminders", {
    method: "POST",
    headers: { "x-telegram-reminder-secret": secret },
    signal: AbortSignal.timeout(55_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error();
  const { data } = await response.json();
  if (data?.incomplete !== false || data?.failed !== 0) throw new Error();
} catch {
  console.error("Telegram reminder tick failed or was incomplete; check application logs.");
  process.exitCode = 1;
}
