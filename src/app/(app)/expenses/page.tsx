import Link from "next/link";
import { requireUser } from "@/server/auth";
import { budgetOverview } from "@/server/services/finance";
import { PageHeader, PageShell } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/misc";
import { FinanceTabs } from "@/components/finance/finance-tabs";
import { BudgetClient } from "./budget-client";
import { TradingCapitalEstimate } from "./trading-capital-estimate";
import { fmtIDR, fmtIDRExact, fmtNum } from "@/lib/money";
import { PiggyBank } from "lucide-react";
import { getJisdorQuote } from "@/server/services/jisdor";
import { JisdorRateNote } from "@/components/finance/jisdor-rate-note";
import { formatFxEstimate } from "@/lib/finance/exchange";
import { monthlyToWeekly } from "@/lib/finance/withdrawal";

export const metadata = { title: "Kebutuhan Bulanan" };

export default async function ExpensesPage() {
  const user = await requireUser();
  const [overview, fx] = await Promise.all([budgetOverview(user.id), getJisdorQuote()]);

  return (
    <PageShell>
      <PageHeader
        title="Keuangan Pribadi"
        subtitle="Kelola kebutuhan bulanan, hutang, dan arus kas dari hasil trading"
        actions={<FinanceTabs current="expenses" />}
      />

      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="border-indigo-soft/30 bg-indigo/10">
          <CardContent className="flex items-start gap-3.5 p-4 sm:gap-4">
            <span className="mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-indigo-soft/20">
              <PiggyBank className="h-5 w-5 text-indigo-soft" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted">Kebutuhan Bulanan (terencana)</p>
              <p className="tnum wrap-anywhere text-xl font-bold sm:text-2xl">{fmtIDRExact(overview.planned)}</p>
              <p className="tnum wrap-anywhere text-[11px] text-indigo-soft">≈ {fmtIDR(monthlyToWeekly(overview.planned))} / minggu</p>
              {fx ? <p className="tnum mt-1 text-sm text-ink">{formatFxEstimate(overview.planned, "IDR", fx)} / bulan</p> : null}
              <JisdorRateNote quote={fx} />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center justify-between gap-2">
              <span>Periode: {overview.periodStart.toLocaleDateString("id-ID", { month: "long", year: "numeric", timeZone: user.timezone })}</span>
              <Badge tone={overview.coveragePct >= 100 ? "success" : overview.coveragePct > 0 ? "warn" : "neutral"}>
                {fmtNum(overview.coveragePct, 1)}% terdanai
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2.5">
            <Progress value={Math.min(overview.coveragePct, 100)} label="Terdanai" />
            <div className="tnum flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint">
              <span className="wrap-anywhere">Terdanai {fmtIDRExact(overview.funded)}</span>
              <span aria-hidden className="hidden sm:inline">·</span>
              <span className="wrap-anywhere">Terpakai {fmtIDRExact(overview.totalSpent)}</span>
              <span aria-hidden className="hidden sm:inline">·</span>
              <span className="wrap-anywhere">Target {fmtIDRExact(overview.planned)}</span>
            </div>
            <div>
              <Link
                href="/finance/allocation"
                className="inline-flex items-center text-xs font-medium text-indigo-soft underline-offset-4 hover:underline"
              >
                Kelola alokasi laba →
              </Link>
            </div>
          </CardContent>
        </Card>
      </div>

      <TradingCapitalEstimate userId={user.id} planned={overview.planned.toString()} quote={fx} />
      <BudgetClient
        uncategorizedSpent={overview.uncategorizedSpent.toString()}
        categories={overview.categories.map((c) => ({
          id: c.id,
          name: c.name,
          plannedAmount: c.plannedAmount.toString(),
          spent: c.spent.toString(),
          isActive: c.isActive,
        }))}
      />
    </PageShell>
  );
}
