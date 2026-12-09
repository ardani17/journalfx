import { ApiError, handleRouteError, ok } from "@/lib/api";
import { requireUser } from "@/server/auth";
import { unlinkMt5Cashflow } from "@/server/services/ledger";

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const { searchParams } = new URL(req.url);
    const dealId = searchParams.get("dealId");
    const expected = new Date(searchParams.get("expected") ?? "");
    if (!dealId || !/^[1-9]\d{0,19}$/.test(dealId) || !Number.isFinite(expected.getTime())) throw new ApiError(400, "Tautan MT5 tidak valid.");
    await unlinkMt5Cashflow(user.id, id, dealId, expected);
    return ok(null);
  } catch (e) {
    return handleRouteError(e);
  }
}
