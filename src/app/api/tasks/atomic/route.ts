import { handleRouteError, ok, parseBody, privateNoStore } from "@/lib/api";
import { taskDateSchema, taskIdentitySchema } from "@/lib/validation/tasks";
import { requireUser } from "@/server/auth";
import { getAtomicTasks, saveTaskIdentity } from "@/server/services/atomic-tasks";

export async function GET(req: Request) {
  try {
    const user = await requireUser();
    const date = taskDateSchema.optional().parse(new URL(req.url).searchParams.get("date") ?? undefined);
    return privateNoStore(ok(await getAtomicTasks(user, date)));
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(req: Request) {
  try {
    const user = await requireUser();
    const { identity } = await parseBody(req, taskIdentitySchema);
    await saveTaskIdentity(user.id, identity);
    return ok(null);
  } catch (error) {
    return handleRouteError(error);
  }
}
