import { z } from "zod";
import { requireUser } from "@/server/auth";
import { getAccount } from "@/server/services/accounts";
import { byStrategy, coreMetrics } from "@/server/services/analytics";
import { ApiError, handleRouteError, ok, privateNoStore } from "@/lib/api";

const isoDate = z.iso.date().or(z.iso.datetime({ offset: true }));

function dateBound(value: string | null, name: "from" | "to") {
  if (value === null) return undefined;
  const date = new Date(value);
  if (!isoDate.safeParse(value).success || value.startsWith("0000") ||
      !Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) {
    throw new ApiError(400, `Tanggal ${name} harus berupa tanggal ISO atau waktu ISO dengan zona waktu.`);
  }
  return date;
}

export async function GET(req: Request) {
  try {
    const user = await requireUser();
    const { searchParams } = new URL(req.url);
    const accountId = searchParams.get("accountId") || undefined;
    const from = dateBound(searchParams.get("from"), "from");
    const to = dateBound(searchParams.get("to"), "to");
    if (from && to && from >= to) throw new ApiError(400, "Tanggal from harus sebelum to (batas akhir eksklusif).");
    const account = accountId ? await getAccount(user.id, accountId) : undefined;
    const [core, strategies] = await Promise.all([
      coreMetrics(user.id, { accountId, from, to }),
      byStrategy(user.id),
    ]);
    return privateNoStore(ok({
      core,
      strategies,
      meta: {
        filtersApplyTo: "core",
        core: {
          currency: account?.currency ?? "USD",
          accountScope: account ? "single_account" : "all_accounts",
          accountId: account?.id ?? null,
          dateRange: { from: from?.toISOString() ?? null, toExclusive: to?.toISOString() ?? null },
          netPnlSource: "ledger",
          netPnlDateField: "occurredAt",
          tradeStatsDateField: "exitAt",
          includesSeparateLedgerFees: true,
        },
        strategies: {
          currency: "USD",
          accountScope: "all_accounts",
          dateScope: "all_time",
          netPnlSource: "trade.realizedPnl",
          includesSeparateLedgerFees: false,
        },
      },
    }));
  } catch (e) {
    return privateNoStore(handleRouteError(e));
  }
}
