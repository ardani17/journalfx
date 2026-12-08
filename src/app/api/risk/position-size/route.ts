import { prisma } from "@/server/db";
import { requireUser } from "@/server/auth";
import { positionSize } from "@/lib/finance/risk";
import { usdContractSize } from "@/lib/finance/trades";
import { positionSizeSchema } from "@/lib/validation/planning";
import { handleRouteError, ok, parseBody, ApiError } from "@/lib/api";

export async function POST(req: Request) {
  try {
    await requireUser();
    const input = await parseBody(req, positionSizeSchema);
    const instrument = await prisma.instrument.findFirst({
      where: { ownerId: null, symbol: input.symbol.toUpperCase() },
    });
    if (!instrument) throw new ApiError(404, `Spesifikasi ${input.symbol} tidak ditemukan`);
    const contractSize = usdContractSize(instrument);
    if (!contractSize) throw new ApiError(400, `Risiko ${instrument.symbol} tidak dapat dihitung dalam USD`);

    const result = positionSize({
      balance: input.balance,
      riskPct: input.riskPct,
      entry: input.entry,
      stopLoss: input.stopLoss,
      contractSize,
      costPerLot: input.costPerLot ?? 0,
      lotStep: instrument.lotStep,
      lotMin: instrument.lotMin,
      lotMax: instrument.lotMax,
      tickValueUsd: instrument.tickValue,
    });
    return ok({
      ...result,
      riskAmount: result.riskAmount.toString(),
      slDistance: result.slDistance.toString(),
      rawLots: result.rawLots.toString(),
      lots: result.lots.toString(),
      actualRisk: result.actualRisk.toString(),
    });
  } catch (e) {
    return handleRouteError(e);
  }
}
