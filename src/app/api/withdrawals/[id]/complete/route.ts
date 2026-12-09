import { requireUser } from "@/server/auth";
import { completeWithdrawal, relinkWithdrawalReceipt } from "@/server/services/withdrawals";
import { wdCompleteSchema } from "@/lib/validation/finance";
import { ApiError, handleRouteError, ok, parseBody } from "@/lib/api";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const dealId = new URL(req.url).searchParams.get("dealId");
    if (!dealId || !/^[1-9]\d{0,19}$/.test(dealId)) throw new ApiError(400, "Nomor deal MT5 tidak valid.");
    await relinkWithdrawalReceipt(user.id, id, dealId);
    return ok(null);
  } catch (e) {
    return handleRouteError(e);
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const input = await parseBody(req, wdCompleteSchema);
    return ok(await completeWithdrawal(user.id, id, input, req));
  } catch (e) {
    return handleRouteError(e);
  }
}
