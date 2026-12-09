import { requireUser } from "@/server/auth";
import { completeWithdrawal, relinkWithdrawalReceipt } from "@/server/services/withdrawals";
import { wdCompleteSchema } from "@/lib/validation/finance";
import { ApiError, handleRouteError, ok, parseBody } from "@/lib/api";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const { searchParams } = new URL(req.url);
    const dealId = searchParams.get("dealId");
    const expected = new Date(searchParams.get("expected") ?? "");
    const accountId = searchParams.get("accountId") || undefined;
    if (!dealId || !/^[1-9]\d{0,19}$/.test(dealId) || !Number.isFinite(expected.getTime()) || (accountId && !/^[a-z0-9]{1,64}$/i.test(accountId))) {
      throw new ApiError(400, "Pilihan koreksi MT5 tidak valid.");
    }
    await relinkWithdrawalReceipt(user.id, id, dealId, expected, accountId);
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
