import { requireUser } from "@/server/auth";
import { addCategory, removeCategory, updateCategory } from "@/server/services/finance";
import { categorySchema, categoryUpdateSchema } from "@/lib/validation/finance";
import { handleRouteError, ok, parseBody } from "@/lib/api";

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const input = await parseBody(req, categorySchema);
    return ok(await addCategory(user.id, input.name, input.plannedAmount, req), 201);
  } catch (e) {
    return handleRouteError(e);
  }
}

export async function PATCH(req: Request) {
  try {
    const user = await requireUser();
    const input = await parseBody(req, categoryUpdateSchema);
    return ok(await updateCategory(user.id, input.id, { name: input.name, plannedAmount: input.plannedAmount }, req));
  } catch (e) {
    return handleRouteError(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const user = await requireUser();
    const id = new URL(req.url).searchParams.get("id") ?? "";
    await removeCategory(user.id, id, req);
    return ok({ deleted: true });
  } catch (e) {
    return handleRouteError(e);
  }
}
