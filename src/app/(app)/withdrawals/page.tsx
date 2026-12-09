import { requireUser } from "@/server/auth";
import { listAccounts } from "@/server/services/accounts";
import { getRecommendation, listWithdrawals, listWithdrawalSourceAccounts } from "@/server/services/withdrawals";
import { PageHeader, PageShell } from "@/components/ui/page-header";
import { WithdrawalsClient } from "./withdrawals-client";

export const metadata = { title: "Penarikan Dana" };

export default async function WithdrawalsPage() {
  const user = await requireUser();
  const [bundle, history] = await Promise.all([
    getRecommendation(user.id),
    listWithdrawals(user.id),
  ]);
  const completionAccounts = history.some((w) => w.canRelinkReceipt || (!w.accountId && (w.status === "REQUESTED" || w.status === "RECOMMENDED")))
    ? (await listAccounts(user.id)).map(({ id, name }) => ({ id, name })) : [];
  const accounts = bundle.recommendation.recommended.gt(0)
    ? await listWithdrawalSourceAccounts(user.id, bundle.projectId)
    : [];

  return (
    <PageShell>
      <PageHeader
        title="Penarikan Dana"
        subtitle="Rencanakan penarikan laba trading dan catat dana yang diterima dari broker."
      />
      <WithdrawalsClient
        completionAccounts={completionAccounts}
        accounts={accounts.map(({ id, name, balanceUsd }) => ({ id, name, balanceUsd: balanceUsd.toString() }))}
        rec={{
          eligible: bundle.recommendation.eligibleProfit.toString(),
          recommended: bundle.recommendation.recommended.toString(),
          profitOnlyCap: bundle.recommendation.profitOnlyCap.toString(),
          needsCap: bundle.recommendation.needsCap?.toString() ?? null,
          cashCap: bundle.recommendation.cashCap.toString(),
          zeroReasons: bundle.recommendation.zeroReasons,
          warnings: bundle.recommendation.warnings,
          caps: bundle.recommendation.caps,
        }}
        rule={bundle.rule}
        cumulativePnl={bundle.cumulativePnl.toString()}
        hwm={bundle.hwm.toString()}
        periodProfit={bundle.periodProfit.toString()}
        periodTaken={bundle.periodTaken.toString()}
        availableCash={bundle.availableCash.toString()}
        latestFx={bundle.latestFx}
        history={history.map((w) => ({
          id: w.id,
          accountId: w.accountId,
          status: w.status,
          amountUSD: w.amountUSD.toString(),
          fxRate: w.fxRate?.toString() ?? null,
          receivedAmount: w.receivedAmount?.toString() ?? null,
          fees: w.fees?.toString() ?? null,
          note: w.note,
          mt5DealId: w.mt5DealId,
          canMatchMt5Debit: w.canMatchMt5Debit,
          canRelinkReceipt: w.canRelinkReceipt,
          canCorrectAccount: w.canCorrectAccount,
          createdAt: w.createdAt.toISOString(),
          updatedAt: w.updatedAt.toISOString(),
          completedAt: w.completedAt?.toISOString() ?? null,
        }))}
      />
    </PageShell>
  );
}
