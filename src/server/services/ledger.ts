import { userTimezone } from "./time";
import { Prisma, type LedgerEntryType } from "@/generated/prisma/client";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { audit } from "@/server/audit";
import { D, Decimal, fmtUSD0, tradingAmountToUsd } from "@/lib/money";
import { startOfUTCDay, zonedPeriod } from "@/lib/dates";
import type { CreateTransactionInput } from "@/lib/validation/ledger";
import { lockTradeWrites } from "./trades";

/**
 * Ledger — single source of truth for account money.
 *
 * Signed convention:
 *   DEPOSIT +amount | WITHDRAWAL −amount | REALIZED_PNL ±amount
 *   ADJUSTMENT ±amount | FEE −amount | REVERSAL −(signed original)
 *
 * Closing balance = opening + realizedNetPnL + deposits − withdrawals + adjustments
 * is COMPUTED from rows; never stored. Rows are immutable — corrections append a
 * REVERSAL row referencing the original via reversalOfId.
 */

export function signedAmount(type: LedgerEntryType, amount: Decimal): Decimal {
  switch (type) {
    case "DEPOSIT":
    case "REALIZED_PNL":
    case "ADJUSTMENT":
    case "REVERSAL":
      return amount; // already signed at write time
    case "WITHDRAWAL":
    case "FEE":
      return amount.neg();
  }
}

export interface TransactionFilter {
  accountId?: string;
  type?: LedgerEntryType;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
}

/** Reversals retain their event date while inheriting the original's reporting type. */
export async function attributedLedger(userId: string, db: Prisma.TransactionClient = prisma) {
  const rows = await db.accountTransaction.findMany({
    where: { userId }, orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
  });
  const originals = new Map(rows.map((r) => [r.id, r]));
  return rows.map((row) => {
    const original = row.reversalOfId ? originals.get(row.reversalOfId) : undefined;
    return original ? { ...row, type: original.type, sourceTradeId: original.sourceTradeId } : row;
  });
}

export function canReverseLedgerEntry(entry: {
  type: LedgerEntryType;
  sourceTradeId: string | null;
  withdrawalId: string | null;
  withdrawal: { receivedAmount: Decimal | null } | null;
}) {
  return entry.type !== "REVERSAL" && !entry.sourceTradeId &&
    (!entry.withdrawalId || (entry.type === "WITHDRAWAL" && entry.withdrawal?.receivedAmount === null));
}

export async function listTransactions(userId: string, filter: TransactionFilter) {
  const where: Prisma.AccountTransactionWhereInput = {
    userId,
    ...(filter.accountId ? { accountId: filter.accountId } : {}),
    ...(filter.type ? { type: filter.type } : {}),
    ...(filter.from || filter.to
      ? {
          occurredAt: {
            ...(filter.from ? { gte: filter.from } : {}),
            ...(filter.to ? { lt: filter.to } : {}),
          },
        }
      : {}),
  };
  const [items, total] = await Promise.all([
    prisma.accountTransaction.findMany({
      where,
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      take: filter.limit ?? 100,
      skip: filter.offset ?? 0,
      include: {
        account: { select: { id: true, name: true } },
        withdrawal: { select: { receivedAmount: true } },
        reversals: { select: { id: true }, take: 1 },
      },
    }),
    prisma.accountTransaction.count({ where }),
  ]);
  const receiptIds = items.flatMap((row) => row.mt5ReconciledAt && row.withdrawalId && row.withdrawal?.receivedAmount != null ? [row.withdrawalId] : []);
  const receiptMatches = receiptIds.length ? await prisma.auditLog.findMany({
    where: { userId, entity: "Withdrawal", action: "match-mt5-withdrawal", entityId: { in: receiptIds } },
    distinct: ["entityId"], select: { entityId: true },
  }) : [];
  const matchedReceipts = new Set(receiptMatches.map(({ entityId }) => entityId));
  return { items: items.map(({ withdrawal, ...entry }) => ({ ...entry,
    canReverse: canReverseLedgerEntry({ ...entry, withdrawal }) && !entry.reversals.length,
    canUnlink: Boolean(entry.mt5ReconciledAt && entry.mt5DealId && !entry.reversals.length && !matchedReceipts.has(entry.withdrawalId)),
  })), total };
}

export async function createManualTransaction(
  userId: string,
  input: CreateTransactionInput,
  req?: Request,
) {
  const row = await prisma.$transaction(async (tx) => {
    await lockTradeWrites(tx, userId);
    const account = await tx.tradingAccount.findFirst({ where: { id: input.accountId, userId } });
    if (!account) throw new ApiError(404, "Akun tidak ditemukan");
    return tx.accountTransaction.create({
      data: {
        userId,
        accountId: account.id,
        type: input.type,
        amount: signedAmount(input.type, D(input.amount)),
        currency: account.currency,
        occurredAt: input.occurredAt ? new Date(input.occurredAt) : new Date(),
        note: input.note || null,
      },
    });
  });
  await audit({ userId, action: "create", entity: "AccountTransaction", entityId: row.id, after: { ...input }, req });
  return row;
}

/** Corrections never mutate: append a REVERSAL row that negates the original. */
export async function reverseTransaction(userId: string, id: string, reason: string, req?: Request) {
  const { original, reversal } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const original = await tx.accountTransaction.findFirst({
      where: { id, userId }, include: { withdrawal: { select: { receivedAmount: true } } },
    });
    if (!original) throw new ApiError(404, "Transaksi tidak ditemukan");
    if (!canReverseLedgerEntry(original)) {
      throw new ApiError(400, "Entri ini tidak dapat dibatalkan langsung melalui ledger");
    }
    const already = await tx.accountTransaction.findUnique({ where: { reversalOfId: id } });
    if (already) throw new ApiError(400, "Transaksi ini sudah dibatalkan sebelumnya");

    const reversal = await tx.accountTransaction.create({
      data: {
        userId,
        accountId: original.accountId,
        type: "REVERSAL",
        amount: original.amount.neg(),
        currency: original.currency,
        occurredAt: new Date(),
        note: `Pembatalan: ${reason}`,
        reversalOfId: original.id,
      },
    });
    if (original.type === "WITHDRAWAL" && original.withdrawalId) {
      await tx.withdrawal.update({
        where: { id: original.withdrawalId, userId },
        data: { status: "CANCELLED" },
      });
    }
    return { original, reversal };
  });
  await audit({ userId, action: "reverse", entity: "AccountTransaction", entityId: id, before: original, after: reversal, req });
  return reversal;
}

export async function unlinkMt5Cashflow(userId: string, id: string, dealId: string, expected?: Date) {
  return prisma.$transaction(async (tx) => {
    await lockTradeWrites(tx, userId);
    const entry = await tx.accountTransaction.findFirst({
      where: { id, userId, mt5DealId: dealId, type: { in: ["DEPOSIT", "WITHDRAWAL"] }, mt5ReconciledAt: { not: null }, reversals: { none: {} } },
      include: { withdrawal: { select: { receivedAmount: true } } },
    });
    if (!entry?.mt5DealId) throw new ApiError(404, "Tautan arus kas MT5 tidak ditemukan atau sudah berubah.");
    if (expected && entry.mt5ReconciledAt?.getTime() !== expected.getTime()) throw new ApiError(409, "Tautan sudah berubah. Muat ulang ledger.");
    if (entry.withdrawal?.receivedAmount != null && await tx.auditLog.findFirst({
      where: { userId, entity: "Withdrawal", entityId: entry.withdrawalId, action: "match-mt5-withdrawal" }, select: { id: true },
    })) throw new ApiError(409, "Gunakan Koreksi deal MT5 pada riwayat penarikan untuk memperbaiki tautan penerimaan ini.");
    const updated = await tx.accountTransaction.update({ where: { id, userId }, data: {
      mt5DealId: null, mt5ReconciledAt: null,
    } });
    if (entry.withdrawalId && entry.withdrawal?.receivedAmount === null) {
      await tx.withdrawal.update({ where: { id: entry.withdrawalId, userId }, data: { completedAt: entry.occurredAt } });
    }
    await tx.auditLog.create({ data: {
      userId, action: "unlink-mt5-cashflow", entity: "AccountTransaction", entityId: id,
      before: { accountId: entry.accountId, mt5DealId: entry.mt5DealId, mt5ReconciledAt: entry.mt5ReconciledAt?.toISOString() },
    } });
    return updated;
  });
}

export interface AccountBalance {
  deposits: Decimal;
  withdrawals: Decimal;
  realizedPnl: Decimal;
  adjustments: Decimal;
  fees: Decimal;
  balance: Decimal;
}

/** Aggregate in the account currency, or in USD across all accounts. */
export async function computeBalance(userId: string, accountId?: string, upTo?: Date, db: Prisma.TransactionClient = prisma): Promise<AccountBalance> {
  const rows = await db.accountTransaction.findMany({
    where: {
      userId,
      ...(accountId ? { accountId } : {}),
      ...(upTo ? { occurredAt: { lt: upTo } } : {}),
    },
    select: { type: true, amount: true, currency: true, reversalOfId: true },
  });

  // Reversals cancel their original's bucket contribution (net, not gross):
  // a reversed withdrawal must no longer count as withdrawn.
  const reversalIds = rows
    .filter((r) => r.type === "REVERSAL" && r.reversalOfId)
    .map((r) => r.reversalOfId!);
  const originals = reversalIds.length
    ? await db.accountTransaction.findMany({
        where: { id: { in: reversalIds } },
        select: { id: true, type: true },
      })
    : [];
  const typeById = new Map(originals.map((o) => [o.id, o.type]));

  const acc: AccountBalance = {
    deposits: new Decimal(0),
    withdrawals: new Decimal(0),
    realizedPnl: new Decimal(0),
    adjustments: new Decimal(0),
    fees: new Decimal(0),
    balance: new Decimal(0),
  };

  const addToBucket = (type: LedgerEntryType, amt: Decimal) => {
    switch (type) {
      case "DEPOSIT":
        acc.deposits = acc.deposits.add(amt);
        break;
      case "WITHDRAWAL":
        acc.withdrawals = acc.withdrawals.add(amt.neg());
        break;
      case "REALIZED_PNL":
        acc.realizedPnl = acc.realizedPnl.add(amt);
        break;
      case "ADJUSTMENT":
        acc.adjustments = acc.adjustments.add(amt);
        break;
      case "FEE":
        acc.fees = acc.fees.add(amt.neg());
        break;
      case "REVERSAL":
        break;
    }
  };

  for (const r of rows) {
    const amt = accountId ? D(r.amount) : tradingAmountToUsd(r.amount, r.currency);
    acc.balance = acc.balance.add(amt);
    if (r.type === "REVERSAL") {
      const originalType = r.reversalOfId ? typeById.get(r.reversalOfId) : undefined;
      if (originalType) addToBucket(originalType, amt); // amt = −original → cancels bucket
      continue;
    }
    addToBucket(r.type, amt);
  }
  return acc;
}

export interface BalancePoint {
  date: string; // yyyy-MM-dd
  balance: number;
}

/** Daily cumulative balance series (UTC days) for the balance chart. */
export async function balanceSeries(
  userId: string,
  accountId?: string,
  opts?: { from?: Date; to?: Date },
): Promise<BalancePoint[]> {
  const rows = await prisma.accountTransaction.findMany({
    where: {
      userId,
      ...(accountId ? { accountId } : {}),
      ...(opts?.from || opts?.to
        ? {
            occurredAt: {
              ...(opts?.from ? { gte: opts.from } : {}),
              ...(opts?.to ? { lt: opts.to } : {}),
            },
          }
        : {}),
    },
    orderBy: { occurredAt: "asc" },
    select: { occurredAt: true, amount: true, currency: true },
  });
  if (rows.length === 0) return [];

  const byDay = new Map<string, Decimal>();
  for (const r of rows) {
    const key = startOfUTCDay(r.occurredAt).toISOString().slice(0, 10);
    const amount = accountId ? D(r.amount) : tradingAmountToUsd(r.amount, r.currency);
    byDay.set(key, (byDay.get(key) ?? new Decimal(0)).add(amount));
  }
  const days = [...byDay.keys()].sort();
  let running = new Decimal(0);
  const series: BalancePoint[] = [];
  for (const day of days) {
    running = running.add(byDay.get(day) ?? 0);
    series.push({ date: day, balance: Number(running.toFixed(2)) });
  }
  return series;
}

export interface WeeklySummary {
  tradesCount: number;
  realizedPnl: Decimal;
  deposits: Decimal;
  withdrawals: Decimal;
  returnPct: Decimal | null; // vs opening balance of the week
}

export async function weeklySummary(userId: string, at = new Date()): Promise<WeeklySummary> {
  const { start, end } = zonedPeriod("WEEKLY", at, await userTimezone(userId));
  const [opening, totals] = await Promise.all([
    computeBalance(userId, undefined, start),
    ledgerPeriodTotals(userId, { start, end }),
  ]);
  const base = opening.balance;
  const returnPct = base.isZero() ? null : totals.realizedPnl.div(base).times(100);
  return { ...totals, returnPct };
}

export async function ledgerPeriodTotals(userId: string, { start, end }: { start: Date; end: Date }) {
  const rows = await prisma.accountTransaction.findMany({
    where: { userId, occurredAt: { gte: start, lt: end } },
    select: { type: true, amount: true, currency: true, sourceTradeId: true, reversalOfId: true },
  });

  // net attribution: a reversal inside the window cancels its original's bucket; the original may be outside it.
  const reversalIds = rows
    .filter((r) => r.type === "REVERSAL" && r.reversalOfId)
    .map((r) => r.reversalOfId!);
  const originals = reversalIds.length
    ? await prisma.accountTransaction.findMany({
        where: { id: { in: reversalIds } },
        select: { id: true, type: true },
      })
    : [];
  const typeById = new Map(originals.map((o) => [o.id, o.type]));

  let realizedPnl = new Decimal(0);
  let deposits = new Decimal(0);
  let withdrawals = new Decimal(0);
  const tradeIds = new Set<string>();

  const bucket = (type: LedgerEntryType, amt: Decimal) => {
    switch (type) {
      case "REALIZED_PNL":
      case "FEE":
        realizedPnl = realizedPnl.add(amt);
        break;
      case "DEPOSIT":
        deposits = deposits.add(amt);
        break;
      case "WITHDRAWAL":
        withdrawals = withdrawals.add(amt.neg());
        break;
      default:
        break;
    }
  };

  for (const r of rows) {
    const amount = tradingAmountToUsd(r.amount, r.currency);
    if (r.type === "REVERSAL") {
      const originalType = r.reversalOfId ? typeById.get(r.reversalOfId) : undefined;
      if (originalType) bucket(originalType, amount); // cancel original
      continue;
    }
    if (r.type === "REALIZED_PNL" && r.sourceTradeId) tradeIds.add(r.sourceTradeId);
    bucket(r.type, amount);
  }
  return { tradesCount: tradeIds.size, realizedPnl, deposits, withdrawals };
}

/** Milestone achievement check — scans realized balance history (cheap: ledger only). */
export async function checkMilestones(userId: string) {
  const project = await prisma.project.findFirst({
    where: { userId, isActive: true },
    include: { milestones: { orderBy: { order: "asc" } } },
  });
  if (!project) return;
  const series = await balanceSeries(userId);
  const last = series.at(-1);
  if (!last) return;
  const reached = project.milestones.filter((milestone) => !milestone.achievedAt && last.balance >= Number(milestone.amount));
  await Promise.all(reached.map((m) => prisma.$transaction(async (tx) => {
    const { count } = await tx.milestone.updateMany({
      where: { id: m.id, achievedAt: null },
      data: { achievedAt: new Date(), balanceAtHit: last.balance.toFixed(2) },
    });
    if (count === 0) return;
    await tx.notification.create({
      data: {
        userId,
        kind: "milestone",
        title: `Milestone tercapai: ${fmtUSD0(m.amount)}`,
        body: `Balance telah mencapai ${fmtUSD0(m.amount)}.`,
        severity: "INFO",
        link: "/roadmap",
      },
    });
  })));
}
