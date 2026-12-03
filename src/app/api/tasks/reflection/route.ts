import { handleRouteError, ok, parseBody } from "@/lib/api";
import { addUTCDays, calendarDate } from "@/lib/dates";
import { reflectionActivitySchema, taskReflectionSchema } from "@/lib/validation/tasks";
import { requireUser } from "@/server/auth";
import { createActivityFromReflection, saveTaskReflection } from "@/server/services/tasks";

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const input = await parseBody(req, reflectionActivitySchema);
    const tomorrow = addUTCDays(calendarDate(new Date(), user.timezone), 1).toISOString().slice(0, 10);
    const { id, date, created } = await createActivityFromReflection(user.id, input, tomorrow);
    return ok({ id, date }, created ? 201 : 200);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(req: Request) {
  try {
    const user = await requireUser();
    const input = await parseBody(req, taskReflectionSchema);
    await saveTaskReflection(user.id, input);
    return ok(null);
  } catch (error) {
    return handleRouteError(error);
  }
}
