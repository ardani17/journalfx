import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ApiError, handleRouteError, limitRequestBody, ok, parseBody } from "@/lib/api";
import { goalPlanSchema } from "@/lib/finance/goal-compounding";
import { requireUser } from "@/server/auth";
import { setActiveRoadmapPlan } from "@/server/services/roadmap";

const selectionSchema = z.union([
  z.strictObject({ goalPlan: goalPlanSchema }),
  z.strictObject({ goalScenarioId: z.string().min(1).max(128) }),
  z.strictObject({ scenarioId: z.string().min(1).max(128).nullable() }),
]);

export async function PATCH(req: Request) {
  try {
    const user = await requireUser();
    if (req.headers.get("x-roadmap-account") !== user.id) {
      throw new ApiError(409, "Akun telah berubah. Muat ulang halaman.");
    }
    const body = limitRequestBody(req, 4096, "Permintaan Roadmap terlalu besar.");
    const selection = await parseBody(new Response(body), selectionSchema);
    const activePlan = await setActiveRoadmapPlan(user.id, selection);
    revalidatePath("/roadmap");
    revalidatePath("/simulator");
    return ok(activePlan);
  } catch (e) {
    return handleRouteError(e);
  }
}
