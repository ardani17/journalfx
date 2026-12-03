import { z } from "zod";
import { requireUser } from "@/server/auth";
import { runMonteCarlo } from "@/server/services/portfolio";
import { fail, handleRouteError, limitRequestBody, ok, parseBody } from "@/lib/api";

const mcSchema = z.object({
  riskPctPerTrade: z.coerce.number().min(0.1).max(10).optional(),
  tradesPerPath: z.coerce.number().int().min(10).max(520).default(52),
  paths: z.coerce.number().int().min(100).max(5000).default(800),
  seed: z.coerce.number().int().optional(),
}).refine(({ paths, tradesPerPath }) => paths * tradesPerPath <= 100_000, {
  message: "Kurangi jumlah jalur atau trade. Maksimal 100.000 langkah simulasi per permintaan.",
});

const activeSimulationUsers = new Set<string>();

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const body = limitRequestBody(req, 4096, "Permintaan simulasi terlalu besar.");
    const input = await parseBody(new Response(body), mcSchema);
    if (activeSimulationUsers.size >= 2 || activeSimulationUsers.has(user.id)) {
      return fail(429, "Simulasi sedang sibuk. Coba lagi sebentar.");
    }
    activeSimulationUsers.add(user.id);
    const r = await runMonteCarlo(user.id, input).finally(() => {
      activeSimulationUsers.delete(user.id);
    });
    return ok({
      p10: r.p10,
      p50: r.p50,
      p90: r.p90,
      medianFinal: r.medianFinal,
      p10Final: r.p10Final,
      p90Final: r.p90Final,
      riskOfRuinPct: Number(r.riskOfRuinPct.toFixed(2)),
      medianMaxDdPct: r.medianMaxDdPct,
      sampleTrades: r.sampleTrades,
      caveat: r.caveat,
    });
  } catch (e) {
    return handleRouteError(e);
  }
}
