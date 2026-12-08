import { prisma } from "@/server/db";
import { requireUser } from "@/server/auth";
import { computeBalance } from "@/server/services/ledger";
import { getRiskSettings } from "@/server/services/risk";
import { usdContractSize } from "@/lib/finance/trades";
import { PageHeader, PageShell } from "@/components/ui/page-header";
import { CalculatorClient } from "./calculator-client";

export const metadata = { title: "Kalkulator Ukuran Posisi" };

export default async function CalculatorPage() {
  const user = await requireUser();
  const [balances, settings, instruments] = await Promise.all([
    computeBalance(user.id),
    getRiskSettings(user.id),
    prisma.instrument.findMany({ where: { ownerId: null }, orderBy: { symbol: "asc" } }),
  ]);
  const supported = instruments.filter(usdContractSize);
  return (
    <PageShell>
      <PageHeader
        title="Kalkulator Ukuran Posisi"
        subtitle="Khusus instrumen berkuotasi USD. Lot = risiko / (jarak SL × ukuran kontrak + biaya per lot), dibulatkan ke bawah mengikuti lot step broker."
      />
      {supported.length > 0 ? (
        <CalculatorClient
          balance={Number(balances.balance.toFixed(2))}
          defaultRiskPct={Number(settings.riskPerTrade)}
          instruments={supported.map((i) => ({
            symbol: i.symbol,
            contractSize: Number(i.contractSize),
            lotStep: Number(i.lotStep),
            lotMin: Number(i.lotMin),
            lotMax: Number(i.lotMax),
            pricePrecision: i.pricePrecision,
          }))}
        />
      ) : <p className="text-sm text-muted">Belum ada instrumen yang dapat dihitung dalam USD.</p>}
    </PageShell>
  );
}
