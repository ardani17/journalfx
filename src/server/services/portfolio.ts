import { prisma } from "@/server/db";
import { D, Decimal, tradingAmountToUsd } from "@/lib/money";
import { computeBalance } from "./ledger";
import { monteCarlo, MonteCarloRangeError } from "@/lib/finance/montecarlo";
import { ApiError } from "@/lib/api";

const MAX_MONTE_CARLO_HISTORY = 10_000;

/** Portfolio & prop-firm analytics (v1.4.0). */
export interface AccountRow {
  id: string;
  name: string;
  broker: string | null;
  currency: string;
  isProp: boolean;
  balance: Decimal;
  realizedPnl: Decimal;
  winRate: number | null;
  trades: number;
  prop: {
    targetUsd: Decimal | null;
    progressPct: Decimal | null;
    maxDailyLossUsd: Decimal | null;
    maxTotalDdUsd: Decimal | null;
    breached: boolean;
    passed: boolean;
  } | null;
}

export async function portfolioOverview(userId: string): Promise<AccountRow[]> {
  const accounts = await prisma.tradingAccount.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    include: { trades: { where: { status: { in: ["CLOSED", "PARTIAL"] } }, select: { realizedPnl: true } } },
  });
  const balances = await Promise.all(accounts.map((account) => computeBalance(userId, account.id)));
  return accounts.map((a, index) => {
    const bal = balances[index]!;
    const trades = a.trades;
    const wins = trades.filter((t) => t.realizedPnl !== null && D(t.realizedPnl).gt(0)).length;
    const closed = trades.filter((t) => t.realizedPnl !== null);
    const initial = bal.deposits.isZero() ? bal.balance : bal.deposits;

    if (a.isProp) {
      const targetPct = a.propTargetPct ? D(a.propTargetPct) : null;
      const dailyPct = a.propMaxDailyLossPct ? D(a.propMaxDailyLossPct) : null;
      const ddPct = a.propMaxTotalDdPct ? D(a.propMaxTotalDdPct) : null;
      const targetUsd = targetPct ? tradingAmountToUsd(initial, a.currency).times(targetPct).div(100) : null;
      const progressPct = targetUsd && !targetUsd.isZero()
        ? tradingAmountToUsd(bal.realizedPnl, a.currency).div(targetUsd).times(100)
        : null;
      const balanceUsd = tradingAmountToUsd(bal.balance, a.currency);
      const maxDailyUsd = dailyPct ? balanceUsd.times(dailyPct).div(100) : null;
      const maxDdUsd = ddPct ? balanceUsd.times(ddPct).div(100) : null;
      return {
        id: a.id,
        name: a.name,
        broker: a.broker,
        currency: a.currency,
        isProp: true,
        balance: bal.balance,
        realizedPnl: bal.realizedPnl,
        winRate: closed.length > 0 ? (wins / closed.length) * 100 : null,
        trades: closed.length,
        prop: {
          targetUsd,
          progressPct: progressPct ? new Decimal(Number(progressPct.toFixed(2))) : null,
          maxDailyLossUsd: maxDailyUsd,
          maxTotalDdUsd: maxDdUsd,
          breached: progressPct !== null && progressPct.lt(-100), // simplified guard
          passed: progressPct !== null && progressPct.gte(100),
        },
      };
    }
    return {
      id: a.id,
      name: a.name,
      broker: a.broker,
      currency: a.currency,
      isProp: false,
      balance: bal.balance,
      realizedPnl: bal.realizedPnl,
      winRate: closed.length > 0 ? (wins / closed.length) * 100 : null,
      trades: closed.length,
      prop: null,
    };
  });
}

/** Monte Carlo over the user's historical R multiples. */
export async function runMonteCarlo(
  userId: string,
  opts?: { riskPctPerTrade?: number; tradesPerPath?: number; paths?: number; seed?: number },
) {
  const now = new Date();
  const [trades, balances, settings] = await Promise.all([
    prisma.trade.findMany({
      where: {
        userId, status: "CLOSED", entryAt: { lte: now },
        AND: [
          { OR: [{ exitAt: { lte: now } }, { exitAt: null }] },
          { OR: [{ actualR: { not: null } }, { initialRisk: { gt: 0 }, realizedPnl: { not: null } }] },
        ],
      },
      select: { actualR: true, initialRisk: true, realizedPnl: true, account: { select: { currency: true } } },
      orderBy: [{ exitAt: { sort: "desc", nulls: "last" } }, { entryAt: "desc" }, { id: "desc" }],
      take: MAX_MONTE_CARLO_HISTORY,
    }),
    prisma.accountTransaction.groupBy({
      by: ["currency"],
      where: { userId, occurredAt: { lte: now } },
      _sum: { amount: true },
    }),
    prisma.riskSettings.findUnique({ where: { userId } }),
  ]);
  const startingBalance = balances.reduce(
    (total, row) => total.plus(tradingAmountToUsd(row._sum.amount ?? 0, row.currency)),
    D(0),
  );
  // prefer actual R; fall back to realized/risk when R missing but risk known
  const historicalR: number[] = [];
  for (const t of trades) {
    if (t.actualR !== null) historicalR.push(Number(t.actualR));
    else if (t.initialRisk && Number(t.initialRisk) !== 0 && t.realizedPnl !== null) {
      historicalR.push(tradingAmountToUsd(t.realizedPnl, t.account.currency).div(D(t.initialRisk)).toNumber());
    }
  }
  if (!historicalR.length) throw new ApiError(400, "Monte Carlo membutuhkan minimal satu trade historis.");
  try {
    return monteCarlo({
      historicalR,
      startingBalance: Number(startingBalance.toFixed(2)),
      riskPctPerTrade: opts?.riskPctPerTrade ?? Number(settings?.riskPerTrade ?? 1),
      tradesPerPath: opts?.tradesPerPath ?? 52,
      paths: opts?.paths ?? 800,
      maxDdPct: 30,
      seed: opts?.seed ?? 42,
    });
  } catch (error) {
    if (error instanceof MonteCarloRangeError) {
      throw new ApiError(400, "Hasil simulasi di luar rentang angka. Kurangi risiko atau jumlah trade per jalur.");
    }
    throw error;
  }
}
