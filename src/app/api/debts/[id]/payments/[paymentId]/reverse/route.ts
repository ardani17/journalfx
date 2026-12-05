import { requireUser } from "@/server/auth";
import { reverseDebtPayment, serializeDebt } from "@/server/services/finance";
import { handleRouteError, ok } from "@/lib/api";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; paymentId: string }> },
) {
  try {
    const user = await requireUser();
    const { id, paymentId } = await params;
    const result = await reverseDebtPayment(user.id, id, paymentId, req);
    return ok({ debt: serializeDebt(result.debt), reversal: result.reversal }, 201);
  } catch (e) {
    return handleRouteError(e);
  }
}
