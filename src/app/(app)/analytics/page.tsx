import { requireUser } from "@/server/auth";
import { byStrategy, coreMetrics, dailyPnl } from "@/server/services/analytics";
import { PageHeader, PageShell } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatCard } from "@/components/ui/stat-card";
import { Badge } from "@/components/ui/badge";
import { Table, TableWrap, TBody, TD, THead, TH, TR, EmptyRow } from "@/components/ui/table";
import { DailyPnlChart } from "./daily-pnl-chart";
import { InsightsPanel } from "./insights-panel";
import { portfolioOverview } from "@/server/services/portfolio";
import { buildInsights } from "@/server/services/economic-events";
import { aiJournalConfig } from "@/server/services/ai-journal";
import { fmtNum, fmtTradingDelta, fmtTradingMoney, fmtUSD, fmtUSDdelta } from "@/lib/money";
import { zonedPeriod, addUTCDays } from "@/lib/dates";
import { Activity, Percent, Scale, Target, TrendingUp } from "lucide-react";

export const metadata = { title: "Laporan & Analisis" };

export default async function AnalyticsPage() {
  const user = await requireUser();
  const { end: to } = zonedPeriod("DAILY", new Date(), user.timezone);
  const from30 = addUTCDays(to, -30);
  const [core, strategies, days, insights, portfolio] = await Promise.all([
    coreMetrics(user.id),
    byStrategy(user.id),
    dailyPnl(user.id, from30, to),
    buildInsights(user.id),
    portfolioOverview(user.id),
  ]);

  return (
    <PageShell>
      <PageHeader
        title="Laporan & Analisis"
        subtitle="Evaluasi performa trading dan perkembangan proyek."
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Total P/L"
          value={fmtUSDdelta(core.netPnl)}
          tone={core.netPnl.isPositive() ? "primary" : "loss"}
          icon={TrendingUp}
          sub="Ledger · semua akun · seluruh riwayat (USD)"
        />
        <StatCard label="Tingkat Kemenangan" value={core.winRate !== null ? `${fmtNum(core.winRate, 1)}%` : "N/A"} icon={Percent} sub={`${core.wins}W / ${core.losses}L`} />
        <StatCard
          label="Faktor Laba"
          value={core.profitFactor !== null ? fmtNum(core.profitFactor, 2) : "N/A"}
          icon={Scale}
          sub={core.avgWin && core.avgLoss ? `AvgW ${fmtUSD(core.avgWin)} / AvgL ${fmtUSD(core.avgLoss)}` : undefined}
        />
        <StatCard
          label="Ekspektasi / Trade"
          value={core.expectancy !== null ? fmtUSDdelta(core.expectancy) : "N/A"}
          icon={Target}
          sub={core.avgR !== null ? `Avg ${fmtNum(core.avgR, 2)}R` : undefined}
        />
      </div>
      {core.sampleWarning && core.totalTrades > 0 ? (
        <p className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn" role="status">
          Peringatan sampel: {core.totalTrades} trade tertutup (&lt;30) — interpretasi metrik dengan hati-hati.
        </p>
      ) : null}

      <Card>
        <CardHeader><CardTitle>P/L Harian (30 hari)</CardTitle></CardHeader>
        <CardContent>
          {days.some((d) => d.trades > 0) ? (
            <DailyPnlChart data={days.map(({ date, pnl, trades }) => ({ date, pnl: pnl.toNumber(), trades }))} />
          ) : (
            <p className="py-10 text-center text-xs text-faint">Belum ada trade tertutup — grafik P/L harian akan muncul di sini.</p>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-3 lg:grid-cols-2">
        <TableWrap>
          <Table>
            <caption className="px-3 py-2 text-left text-sm font-semibold">
              P&amp;L trade per strategi (USD)
              <span className="mt-1 block text-xs font-normal text-muted">Semua akun · seluruh riwayat. Fee ledger terpisah tidak dialokasikan ke strategi. Biaya dalam P&amp;L trade tidak dipotong lagi.</span>
            </caption>
            <THead><TR><TH>Strategi</TH><TH className="text-right">Transaksi</TH><TH className="text-right">Tingkat Kemenangan</TH><TH className="text-right">P&amp;L Neto</TH></TR></THead>
            <TBody>
              {strategies.length === 0 ? (
                <EmptyRow colSpan={4}>Belum ada data strategi</EmptyRow>
              ) : (
                strategies.map((s) => (
                  <TR key={s.strategyId ?? "none"}>
                    <TD className="text-xs font-medium">{s.name}</TD>
                    <TD className="tnum text-right text-xs">{s.trades}</TD>
                    <TD className="tnum text-right text-xs">{s.winRate !== null ? `${fmtNum(s.winRate, 1)}%` : "—"}</TD>
                    <TD className={`tnum text-right text-xs font-semibold ${s.netPnl.isPositive() ? "text-primary" : "text-loss"}`}>
                      {fmtUSDdelta(s.netPnl)}
                    </TD>
                  </TR>
                ))
              )}
            </TBody>
          </Table>
        </TableWrap>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Activity className="h-4 w-4 text-primary" aria-hidden /> Statistik Lanjutan</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-2 gap-x-4 text-xs">
            <StatRow label="Rentetan Untung Terpanjang" value={`${core.maxWinStreak}`} />
            <StatRow label="Rentetan Rugi Terpanjang" value={`${core.maxLossStreak}`} />
            <StatRow label="Trade Terbaik" value={fmtUSDdelta(core.bestTrade)} tone="pos" />
            <StatRow label="Trade Terburuk" value={fmtUSDdelta(core.worstTrade)} tone="neg" />
            <StatRow label="Durasi Rata-rata" value={core.avgHoldMinutes !== null ? `${core.avgHoldMinutes} mnt` : "N/A"} />
            <StatRow label="Laba Kotor" value={fmtUSD(core.grossWin)} />
            <StatRow label="Rugi Kotor" value={fmtUSD(core.grossLoss)} />
            <StatRow label="Break Even" value={`${core.breakEven}`} />
          </CardContent>
        </Card>
      </div>

      <InsightsPanel
        insights={insights.insights}
        coverage={insights.dataCoverage}
        closedTrades={core.closedTrades}
        aiAvailable={Boolean(aiJournalConfig())}
      />

      {/* Portfolio & prop firm */}
      <div>
        <h2 className="mb-2 text-sm font-semibold">Portfolio & Prop Firm</h2>
        <TableWrap>
          <Table>
            <THead>
              <TR><TH>Akun</TH><TH>Jenis</TH><TH className="text-right">Saldo</TH><TH className="text-right">P&L Terealisasi</TH><TH className="text-right">Tingkat Kemenangan</TH><TH className="text-right">Transaksi</TH>{portfolio.some((p) => p.isProp) ? <TH>Tantangan</TH> : null}</TR>
            </THead>
            <TBody>
              {portfolio.map((p) => (
                <TR key={p.id}>
                  <TD className="text-xs font-medium">{p.name}{p.broker ? <span className="ml-1 text-faint">· {p.broker}</span> : null}</TD>
                  <TD>{p.isProp ? <Badge tone="purple">Prop</Badge> : <Badge tone="neutral">Personal</Badge>}</TD>
                  <TD className="tnum text-right text-xs">{fmtTradingMoney(p.balance, p.currency)}</TD>
                  <TD className={`tnum text-right text-xs font-semibold ${p.realizedPnl.isPositive() ? "text-primary" : p.realizedPnl.isNegative() ? "text-loss" : ""}`}>{fmtTradingDelta(p.realizedPnl, p.currency)}</TD>
                  <TD className="tnum text-right text-xs">{p.winRate !== null ? `${fmtNum(p.winRate, 1)}%` : "—"}</TD>
                  <TD className="tnum text-right text-xs">{p.trades}</TD>
                  {portfolio.some((x) => x.isProp) ? (
                    <TD className="text-xs">
                      {p.prop
                        ? p.prop.passed
                          ? <Badge tone="success">Target tercapai</Badge>
                          : p.prop.breached
                            ? <Badge tone="danger">Breach</Badge>
                            : `Progress ${p.prop.progressPct !== null ? fmtNum(p.prop.progressPct, 1) : "—"}%${p.prop.targetUsd ? ` dari ${fmtUSD(p.prop.targetUsd)}` : ""}`
                        : "—"}
                    </TD>
                  ) : null}
                </TR>
              ))}
            </TBody>
          </Table>
        </TableWrap>
      </div>

    </PageShell>
  );
}

function StatRow({ label, value, tone }: { label: string; value: string; tone?: "pos" | "neg" }) {
  return (
    <div className="flex items-center justify-between border-b border-line-soft py-1.5">
      <span className="text-faint">{label}</span>
      <span className={`tnum font-medium ${tone === "pos" ? "text-primary" : tone === "neg" ? "text-loss" : "text-ink"}`}>{value}</span>
    </div>
  );
}
