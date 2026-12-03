import { z } from "zod";
import { requireUser } from "@/server/auth";
import { channelConfig, dispatchNotification, updateChannel } from "@/server/services/notify-channels";
import { prisma } from "@/server/db";
import { handleRouteError, ok, parseBody } from "@/lib/api";
import { APP_NAME } from "@/lib/brand";

const reminderTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Gunakan format jam 24 jam (HH:mm).").optional();
const quietHour = z.union([z.number(), z.string().regex(/^\d{1,2}$/).transform(Number)])
  .pipe(z.number().int().min(0).max(23)).optional();
const schedule = { reminderMorning: reminderTime, reminderNoon: reminderTime, reminderNight: reminderTime };
const channelSchema = z.strictObject({
  quietStartHour: quietHour,
  quietEndHour: quietHour,
  isActive: z.boolean().optional(),
  reminderEnabled: z.boolean().optional(),
  ...schedule,
  expectedSchedule: z.strictObject(schedule).required().optional(),
}).refine(({ reminderMorning, reminderNoon, reminderNight, expectedSchedule }) => {
  if (reminderMorning === undefined && reminderNoon === undefined && reminderNight === undefined) return !expectedSchedule;
  if (!reminderMorning || !reminderNoon || !reminderNight) return false;
  return reminderMorning < reminderNoon && reminderNoon < reminderNight;
}, { message: "Isi ketiga jam pengingat dengan urutan: pagi, siang, lalu malam." });

export async function GET() {
  try {
    const user = await requireUser();
    const response = ok(await channelConfig(user.id));
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (e) {
    return handleRouteError(e);
  }
}

export async function PUT(req: Request) {
  try {
    const user = await requireUser();
    const { expectedSchedule, ...input } = await parseBody(req, channelSchema);
    return ok(await updateChannel(user.id, input, expectedSchedule));
  } catch (e) {
    return handleRouteError(e);
  }
}

/** Test delivery uses the same route to the owner's chat as other notifications. */
export async function POST() {
  try {
    const user = await requireUser();
    const notif = await prisma.notification.create({
      data: {
        userId: user.id,
        kind: "journal",
        title: `Tes notifikasi ${APP_NAME}`,
        body: "Jika Anda menerima pesan ini di Telegram, channel aktif.",
        severity: "INFO",
      },
    });
    return ok(await dispatchNotification(user.id, notif.id, user.timezone));
  } catch (e) {
    return handleRouteError(e);
  }
}
