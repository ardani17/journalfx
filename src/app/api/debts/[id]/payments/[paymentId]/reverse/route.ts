import { requireUser } from "@/server/auth";
import { reverseDebtPayment, serializeDebt } from "@/server/services/finance";
import { handleRouteError, ok, parseBody } from "@/lib/api";
import { z } from "zod";

const reconciliationSchema = z.object({ cashflowId: z.string().trim().min(1).max(64) });

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; paymentId: string }> },
) {
  try {
    const user = await requireUser();
    const { id, paymentId } = await params;
    const input = req.body ? await parseBody(req, reconciliationSchema) : undefined;
    const result = await reverseDebtPayment(user.id, id, paymentId, req, input?.cashflowId);
    return ok({ debt: serializeDebt(result.debt), reversal: result.reversal }, 201);
  } catch (e) {
    return handleRouteError(e);
  }
}
