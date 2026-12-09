import { ApiError, handleRouteError, ok } from "@/lib/api";
import { requireUser } from "@/server/auth";
import { unlinkMt5Cashflow } from "@/server/services/ledger";

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const dealId = new URL(req.url).searchParams.get("dealId");
    if (!dealId || !/^[1-9]\d{0,19}$/.test(dealId)) throw new ApiError(400, "Nomor deal MT5 tidak valid.");
    await unlinkMt5Cashflow(user.id, id, dealId);
    return ok(null);
  } catch (e) {
    return handleRouteError(e);
  }
}
