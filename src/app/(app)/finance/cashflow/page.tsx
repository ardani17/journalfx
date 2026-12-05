import Link from "next/link";
import { requireUser } from "@/server/auth";
import { financialTotals, listActiveBudgetCategories, listFinancialTransactions } from "@/server/services/finance";
import { PageHeader, PageShell } from "@/components/ui/page-header";
import { FinanceTabs } from "@/components/finance/finance-tabs";
import { StatCard } from "@/components/ui/stat-card";
import { Badge } from "@/components/ui/badge";
import { Table, TableWrap, TBody, TD, TransactionTableHeader, TR, EmptyRow } from "@/components/ui/table";
import { D, fmtIDRExact } from "@/lib/money";
import { fmtDateTimeID } from "@/lib/dates";
import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import { CashflowActions } from "./cashflow-actions";
import { ReverseTxButton } from "./reverse-tx-button";

export const metadata = { title: "Arus Kas" };

const transactionKinds = {
  INCOME: { tone: "success", label: "Pemasukan" },
  EXPENSE: { tone: "danger", label: "Pengeluaran" },
  ALLOCATION: { tone: "warn", label: "Alokasi" },
  REVERSAL: { tone: "warn", label: "Pembatalan" },
} as const;

export default async function CashflowPage({
  searchParams,
}: {
  searchParams: Promise<{ catat?: string }>;
}) {
  const [user, params] = await Promise.all([requireUser(), searchParams]);
  const [txs, { income, expense }, categories] = await Promise.all([
    listFinancialTransactions(user.id),
    financialTotals(user.id),
    listActiveBudgetCategories(user.id),
  ]);

  return (
    <PageShell>
      <PageHeader
        title="Keuangan Pribadi"
        subtitle="Kelola kebutuhan bulanan, hutang, dan arus kas dari hasil trading"
        actions={<FinanceTabs current="cashflow" />}
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Total Pemasukan" value={fmtIDRExact(income)} valueClass="overflow-visible whitespace-normal wrap-anywhere" icon={ArrowDownLeft} tone="primary" />
        <StatCard label="Total Pengeluaran" value={fmtIDRExact(expense)} valueClass="overflow-visible whitespace-normal wrap-anywhere" icon={ArrowUpRight} tone="loss" />
        <StatCard label="Arus Kas Bersih" value={fmtIDRExact(income.minus(expense))} valueClass="overflow-visible whitespace-normal wrap-anywhere" icon={ArrowUpRight} tone={income.minus(expense).gte(0) ? "primary" : "loss"} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Riwayat Transaksi</h2>
        <CashflowActions
          categories={categories}
          initialOpenExpense={params.catat === "pengeluaran"}
        />
      </div>

      <TableWrap>
        <Table>
          <TransactionTableHeader second="Jenis" third="Kategori" note="Keterangan" />
          <TBody>
            {txs.length === 0 ? (
              <EmptyRow colSpan={6}>Belum ada transaksi keuangan pribadi.</EmptyRow>
            ) : (
              txs.map((t) => {
                const absAmount = D(t.amount).abs();
                const isPositiveReversal = t.kind === "REVERSAL" && (t.reversedKind === "EXPENSE" || D(t.amount).gt(0));
                const isPositive = t.kind === "INCOME" || isPositiveReversal;
                const isNeutral = t.kind === "ALLOCATION";
                const amountTone = isNeutral ? "text-ink" : isPositive ? "text-primary" : "text-loss";
                const sign = isNeutral ? "" : isPositive ? "+" : "−";

                return (
                  <TR key={t.id}>
                    <TD className="tnum whitespace-nowrap text-xs">{fmtDateTimeID(t.occurredAt, user.timezone)}</TD>
                    <TD>
                      <Badge tone={transactionKinds[t.kind].tone}>{transactionKinds[t.kind].label}</Badge>
                      {t.reversed ? <span className="ml-1 text-xs text-muted">Dibatalkan</span> : null}
                    </TD>
                    <TD className="text-xs text-muted">
                      {t.category?.name ? (
                        t.category.name
                      ) : t.debtId ? (
                        <Link href={`/debts#debt-${t.debtId}`} className="text-indigo-soft hover:underline">
                          Hutang →
                        </Link>
                      ) : t.withdrawalId ? (
                        <Link href="/withdrawals" className="text-indigo-soft hover:underline">
                          WD Trading →
                        </Link>
                      ) : t.kind === "ALLOCATION" ? (
                        <Link href="/finance/allocation" className="text-indigo-soft hover:underline">
                          {t.bucketName ? `Pos: ${t.bucketName}` : "Alokasi Laba"}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </TD>
                    <TD className={`tnum text-right text-xs font-semibold ${amountTone}${t.reversed ? " opacity-60" : ""}`}>
                      {sign}{fmtIDRExact(absAmount)}
                    </TD>
                    <TD className="max-w-56 truncate text-xs text-faint">{t.description ?? "—"}</TD>
                    <TD className="text-right">
                      {(t.kind === "INCOME" || t.kind === "EXPENSE") && !t.reversalOfId && !t.reversed && !t.withdrawalId && !t.debtId ? (
                        <ReverseTxButton id={t.id} />
                      ) : null}
                    </TD>
                  </TR>
                );
              })
            )}
          </TBody>
        </Table>
      </TableWrap>
    </PageShell>
  );
}
