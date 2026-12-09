import { requireUser } from "@/server/auth";
import { listAccounts } from "@/server/services/accounts";
import { listTransactionsQuery } from "@/lib/validation/ledger";
import { listTransactions } from "@/server/services/ledger";
import { PageHeader, PageShell } from "@/components/ui/page-header";
import { TransactionsClient } from "./transactions-client";

export const metadata = { title: "Transaksi Ledger" };

export default async function TransactionsPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string; accountId?: string; offset?: string }>;
}) {
  const [user, params] = await Promise.all([requireUser(), searchParams]);
  const parsedType = listTransactionsQuery.shape.type.safeParse(params.type);
  const type = parsedType.success ? parsedType.data : undefined;
  const accountId = typeof params.accountId === "string" ? params.accountId : undefined;
  const rawOffset = Number(params.offset);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 && rawOffset <= 2_147_483_647 ? rawOffset : 0;
  const [accounts, { items, total }] = await Promise.all([
    listAccounts(user.id),
    listTransactions(user.id, { type, accountId, limit: 100, offset }),
  ]);

  return (
    <PageShell>
      <PageHeader
        title="Transaksi Ledger"
        subtitle="Periksa setoran, penarikan, laba atau rugi terealisasi, dan penyesuaian saldo."
      />
      <TransactionsClient
        accounts={accounts.map(({ id, name, currency }) => ({ id, name, currency }))}
        rows={items.map((t) => ({
          id: t.id,
          accountId: t.accountId,
          accountName: t.account.name,
          type: t.type,
          amount: t.amount.toString(),
          currency: t.currency,
          occurredAt: t.occurredAt.toISOString(),
          note: t.note,
          mt5DealId: t.mt5DealId,
          canUnlink: t.canUnlink,
          mt5ReconciledAt: t.mt5ReconciledAt?.toISOString() ?? null,
          canReverse: t.canReverse,
        }))}
        total={total}
        offset={offset}
        activeType={type ?? ""}
        activeAccountId={accountId ?? ""}
      />
    </PageShell>
  );
}
