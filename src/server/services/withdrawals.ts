import type { Prisma, WithdrawalStatus } from "@/generated/prisma/client";
import { userTimezone } from "./time";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { audit } from "@/server/audit";
import { D, Decimal, tradingAmountToUsd, usdToTradingAmount } from "@/lib/money";
import { monthlyToWeekly, needsCapForWindow, wdRecommendation } from "@/lib/finance/withdrawal";
import { DEBT_PERIODS_PER_YEAR, debtSchedule, isRecurringDebt } from "@/lib/finance/debt";
import { attributedLedger, computeBalance } from "./ledger";
import { effectiveFinancialTransactions, findMonthlyBudget } from "./finance";
import { zonedPeriod } from "@/lib/dates";
import type { WdRecommendation } from "@/lib/finance/withdrawal";
import { convertUsdIdr, type JisdorQuote } from "@/lib/finance/exchange";
import { getJisdorQuote } from "./jisdor";

/**
 * Withdrawal lifecycle service.
 * RECOMMENDED → REQUESTED → COMPLETED (ledger posting + FX snapshot + finance income)
 * or CANCELLED. HWM is derived from cumulative net P&L at closed weekly boundaries.
 * Current-week reservations consume the allowance without resetting the HWM.
 */

const pendingWithdrawalStatuses: WithdrawalStatus[] = ["REQUESTED", "RECOMMENDED"];

export async function getActiveRule(userId: string, db: Prisma.TransactionClient = prisma) {
  const project = await db.project.findFirst({ where: { userId, isActive: true } });
  if (!project) throw new ApiError(404, "Project belum ada");
  let rule = await db.withdrawalRule.findFirst({
    where: { userId, projectId: project.id },
    orderBy: { activeFrom: "desc" },
  });
  if (!rule) {
    rule = await db.withdrawalRule.create({ data: { userId, projectId: project.id } });
  }
  return rule;
}

export async function updateRule(
  userId: string,
  data: { maxWdRatio?: number; needsTargetIdr?: number | null; reserveUsd?: number; minBalanceUsd?: number | null },
  req?: Request,
) {
  const existing = await getActiveRule(userId);
  // rules are versioned: create a new row, keep history
  const rule = await prisma.withdrawalRule.create({
    data: {
      userId,
      projectId: existing.projectId,
      maxWdRatio: data.maxWdRatio !== undefined ? new Decimal(data.maxWdRatio) : existing.maxWdRatio,
      needsTargetIdr:
        data.needsTargetIdr !== undefined
          ? data.needsTargetIdr === null
            ? null
            : new Decimal(data.needsTargetIdr)
          : existing.needsTargetIdr,
      reserveUsd: data.reserveUsd !== undefined ? new Decimal(data.reserveUsd) : existing.reserveUsd,
      minBalanceUsd:
        data.minBalanceUsd !== undefined
          ? data.minBalanceUsd === null
            ? null
            : new Decimal(data.minBalanceUsd)
          : existing.minBalanceUsd,
      note: (data as { note?: string }).note,
    },
  });
  await audit({ userId, action: "create", entity: "WithdrawalRule", entityId: rule.id, after: data, req });
  return rule;
}

export interface RecommendationBundle {
  projectId: string;
  recommendation: WdRecommendation;
  rule: { maxWdRatio: string; needsTargetIdr: string | null; reserveUsd: string };
  needsWeeklyUsd: Decimal | null;
  cumulativePnl: Decimal;
  hwm: Decimal;
  periodProfit: Decimal;
  periodTaken: Decimal;
  availableCash: Decimal;
  latestFx: JisdorQuote | null;
}

export async function getRecommendation(userId: string, quote?: JisdorQuote | null, db: Prisma.TransactionClient = prisma): Promise<RecommendationBundle> {
  const [rule, timezone, fx] = await Promise.all([
    getActiveRule(userId, db),
    userTimezone(userId, db),
    quote === undefined ? getJisdorQuote() : quote,
  ]);
  const now = new Date();
  const { start: weekStart, end: weekEnd } = zonedPeriod("WEEKLY", now, timezone);
  const ledger = (await attributedLedger(userId, db)).filter((r) => r.occurredAt <= now);
  const pnlRows = ledger.filter((r) => r.type === "REALIZED_PNL" || r.type === "FEE");
  let cumulative = D(0);
  let hwm = D(0);
  let periodProfit = D(0);
  let previousWeek: number | null = null;
  for (const row of pnlRows) {
    const rowWeek = zonedPeriod("WEEKLY", row.occurredAt, timezone).start.getTime();
    if (previousWeek !== null && rowWeek !== previousWeek && previousWeek < weekStart.getTime()) {
      hwm = Decimal.max(hwm, cumulative);
    }
    const amount = tradingAmountToUsd(row.amount, row.currency);
    cumulative = cumulative.plus(amount);
    if (row.occurredAt >= weekStart && row.occurredAt < weekEnd) periodProfit = periodProfit.plus(amount);
    previousWeek = rowWeek;
  }
  if (previousWeek !== null && previousWeek < weekStart.getTime()) hwm = Decimal.max(hwm, cumulative);

  const withdrawals = await db.withdrawal.findMany({ where: { userId, projectId: rule.projectId } });
  let pendingUsd = D(0);
  let completedThisWeekUsd = D(0);
  for (const withdrawal of withdrawals) {
    if (pendingWithdrawalStatuses.includes(withdrawal.status)) {
      pendingUsd = pendingUsd.plus(withdrawal.amountUSD);
    } else if (withdrawal.status === "COMPLETED" && withdrawal.completedAt &&
      withdrawal.completedAt >= weekStart && withdrawal.completedAt < weekEnd) {
      completedThisWeekUsd = completedThisWeekUsd.plus(withdrawal.amountUSD);
    }
  }
  const periodTaken = pendingUsd.plus(completedThisWeekUsd);
  const balances = await computeBalance(userId, undefined, undefined, db);
  const month = zonedPeriod("MONTHLY", now, timezone);
  const { start: mStart, end: mEnd } = month;
  const budget = await findMonthlyBudget(userId, month, db);
  const planned = budget
    ? budget.categories.filter((c) => c.isActive).reduce((sum, c) => sum.plus(c.plannedAmount), D(0))
    : D(rule.needsTargetIdr);
  const personal = (await effectiveFinancialTransactions(userId, db)).filter((r) =>
    r.currency === "IDR" && r.occurredAt >= mStart && r.occurredAt < mEnd);
  const buckets = await db.financialBucket.findMany({ where: { userId, projectId: rule.projectId } });
  const livingIds = new Set(buckets.filter((b) => b.kind === "LIVING").map((b) => b.id));
  const debtIds = new Set(buckets.filter((b) => b.kind === "DEBT").map((b) => b.id));
  const funded = personal.filter((r) => r.kind === "ALLOCATION" && r.bucketId && livingIds.has(r.bucketId))
    .reduce((sum, r) => sum.plus(D(r.amount)), D(0));
  const otherIncome = personal.filter((r) => r.kind === "INCOME" && !r.withdrawalId)
    .reduce((sum, r) => sum.plus(D(r.amount)), D(0));
  const debtFunds = personal.filter((r) => r.kind === "ALLOCATION" && r.bucketId && debtIds.has(r.bucketId))
    .reduce((sum, r) => sum.plus(D(r.amount)), D(0));
  const paymentsByDebt = new Map<string, Decimal>();
  for (const entry of personal) {
    if (entry.kind !== "EXPENSE" || !entry.debtId) continue;
    paymentsByDebt.set(entry.debtId, (paymentsByDebt.get(entry.debtId) ?? D(0)).plus(entry.amount));
  }
  const debts = await db.debt.findMany({ where: { userId, status: "ACTIVE" } });
  let debtDue = D(0);
  let coveredByPayments = D(0);
  for (const debt of debts) {
    const schedule = debtSchedule(debt);
    if (!isRecurringDebt(schedule)) continue;
    const due = D(debt.installmentAmount).times(DEBT_PERIODS_PER_YEAR[schedule]).div(12);
    debtDue = debtDue.plus(due);
    coveredByPayments = coveredByPayments.plus(Decimal.min(due, paymentsByDebt.get(debt.id) ?? 0));
  }
  const outstanding = Decimal.max(planned.minus(funded).minus(otherIncome), 0);
  const outstandingDebt = Decimal.max(debtDue.minus(Decimal.max(debtFunds, coveredByPayments)), 0);
  const needsIdr = needsCapForWindow(outstanding, outstandingDebt);
  const plannedNeeds = planned.plus(debtDue);
  const needsUnconfigured = rule.needsTargetIdr == null && plannedNeeds.isZero();
  const weeklyIdr = Decimal.min(monthlyToWeekly(plannedNeeds), needsIdr);
  const configuredCap = rule.needsTargetIdr == null ? weeklyIdr : Decimal.min(weeklyIdr, monthlyToWeekly(rule.needsTargetIdr));
  const needsWeeklyUsd = convertUsdIdr(configuredCap, "IDR", fx);

  const rec = wdRecommendation({
    cumulativeRealizedPnl: cumulative,
    highWaterMark: hwm,
    periodProfit,
    periodWdTaken: periodTaken,
    maxWdRatioPct: rule.maxWdRatio,
    needsTargetUsd: needsWeeklyUsd ?? undefined,
    availableCash: balances.balance,
    cashReservedUsd: pendingUsd,
    reserveUsd: Decimal.max(D(rule.reserveUsd), D(rule.minBalanceUsd)),
    dataUnknown: needsUnconfigured,
    dataStale: false,
  });
  const recommended = fx ? rec.recommended.toDecimalPlaces(2, Decimal.ROUND_DOWN) : D(0);
  const zeroReasons = [...rec.zeroReasons];
  if (configuredCap.isZero()) {
    if (budget && plannedNeeds.isZero()) {
      zeroReasons.push("Anggaran aktif belum memiliki nominal kebutuhan. Isi nominal pada kategori aktif di Anggaran.");
    } else if (needsUnconfigured) {
      zeroReasons.push("Kebutuhan bulanan belum disetel. Isi Kebutuhan Bulanan di Edit Aturan atau tambahkan anggaran dengan nominal.");
    } else if (plannedNeeds.gt(0) && needsIdr.isZero() && !rule.needsTargetIdr?.isZero()) {
      zeroReasons.push("Kebutuhan yang direncanakan sudah terpenuhi. Cek pemasukan, alokasi, dan pembayaran cicilan yang tercatat.");
    } else {
      zeroReasons.push("Batas kebutuhan Rp0. Cek nominal anggaran dan Kebutuhan Bulanan di Edit Aturan.");
    }
  }
  if (!fx) zeroReasons.unshift("Kurs acuan JISDOR belum tersedia. Coba lagi saat kurs tersedia.");
  else if (rec.recommended.gt(0) && recommended.isZero()) {
    zeroReasons.push("Rekomendasi di bawah minimum $0,01.");
  }

  return {
    projectId: rule.projectId,
    recommendation: { ...rec, recommended, zeroReasons },
    rule: {
      maxWdRatio: rule.maxWdRatio.toString(),
      needsTargetIdr: rule.needsTargetIdr?.toString() ?? null,
      reserveUsd: rule.reserveUsd.toString(),
    },
    needsWeeklyUsd,
    cumulativePnl: cumulative,
    hwm,
    periodProfit,
    periodTaken,
    availableCash: balances.balance,
    latestFx: fx,
  };
}

async function withdrawalSourceBalances(db: Prisma.TransactionClient, userId: string, projectId: string) {
  const accounts = await db.tradingAccount.findMany({
    where: { userId, projectId, isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, currency: true },
  });
  if (accounts.length === 0) return [];

  const accountIds = accounts.map((account) => account.id);
  const [totals, pending] = await Promise.all([
    db.accountTransaction.groupBy({
      by: ["accountId"], where: { userId, accountId: { in: accountIds } }, _sum: { amount: true },
    }),
    db.withdrawal.groupBy({
      by: ["accountId"],
      where: { userId, projectId, accountId: { in: accountIds }, status: { in: pendingWithdrawalStatuses } },
      _sum: { amountUSD: true },
    }),
  ]);
  const byAccount = new Map(totals.map((row) => [row.accountId, row._sum.amount]));
  const reservedByAccount = new Map(pending.map((row) => [row.accountId, row._sum.amountUSD]));
  return accounts.map(({ id, name, currency }) => ({
    id,
    name,
    balanceUsd: tradingAmountToUsd(byAccount.get(id), currency).minus(D(reservedByAccount.get(id)))
      .toDecimalPlaces(2, Decimal.ROUND_DOWN),
  }));
}

export async function listWithdrawalSourceAccounts(userId: string, projectId: string) {
  return (await withdrawalSourceBalances(prisma, userId, projectId)).filter((account) => account.balanceUsd.gt(0));
}

export async function listWithdrawals(userId: string) {
  const withdrawals = await prisma.withdrawal.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      transactions: {
        where: { mt5DealId: { not: null } },
        select: { mt5DealId: true, reversals: { select: { id: true }, take: 1 } }, take: 1,
      },
    },
  });
  const matched = await prisma.auditLog.findMany({ where: {
    userId, entity: "Withdrawal", action: "match-mt5-withdrawal", entityId: { in: withdrawals.map(({ id }) => id) },
  }, distinct: ["entityId"], select: { entityId: true, after: true } });
  const matchedIds = new Map(matched.map(({ entityId, after }) => [entityId, (after as { allowAccountCorrection?: boolean } | null)?.allowAccountCorrection === true]));
  return withdrawals.map(({ transactions, ...withdrawal }) => ({
    ...withdrawal, mt5DealId: transactions[0]?.mt5DealId ?? null,
    canMatchMt5Debit: transactions.some((entry) => !entry.reversals.length),
    canRelinkReceipt: matchedIds.has(withdrawal.id),
    canCorrectAccount: matchedIds.get(withdrawal.id) ?? false,
  }));
}

export async function requestWithdrawal(userId: string, amountUsd: number, note?: string, req?: Request, accountId?: string) {
  const amount = D(amountUsd);
  if (!amount.isFinite() || !amount.gt(0) || amount.decimalPlaces() > 2 || amount.gte("1e16")) {
    throw new ApiError(400, "Masukkan jumlah USD positif dengan maksimal dua angka desimal.");
  }

  const fx = await getJisdorQuote();
  if (!fx) throw new ApiError(503, "Kurs acuan JISDOR belum tersedia. Coba lagi nanti.");

  const w = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const { recommendation, projectId } = await getRecommendation(userId, fx, tx);
    if (amount.gt(recommendation.recommended)) {
      throw new ApiError(
        400,
        `Jumlah ${amountUsd} melebihi rekomendasi ${recommendation.recommended.toFixed(2)} — kurangi jumlah atau perbaiki data`,
      );
    }
    const accounts = await withdrawalSourceBalances(tx, userId, projectId);
    const account = accountId ? accounts.find((a) => a.id === accountId) : accounts.length === 1 ? accounts[0] : null;
    if (!account) throw new ApiError(400, "Pilih akun sumber withdrawal yang aktif");
    if (account.balanceUsd.lt(amount)) throw new ApiError(400, "Saldo yang tersedia di akun sumber tidak mencukupi");
    const w = await tx.withdrawal.create({
      data: {
        userId,
        projectId,
        accountId: account.id,
        status: "REQUESTED",
        amountUSD: amount,
        note: note ?? null,
        requestedAt: new Date(),
      },
    });
    return w;
  });

  await audit({ userId, action: "create", entity: "Withdrawal", entityId: w.id, after: { amountUsd, note }, req });
  return w;
}

export async function completeWithdrawal(
  userId: string,
  id: string,
  input: { fxRate: number; receivedAmount: number; fees?: number; note?: string; mt5DealId?: string | null; accountId?: string },
  req?: Request,
) {
  const w = await prisma.withdrawal.findFirst({ where: { id, userId } });
  if (!w) throw new ApiError(404, "Withdrawal tidak ditemukan");
  if (w.status === "COMPLETED") throw new ApiError(400, "Withdrawal sudah selesai");
  if (w.status === "CANCELLED") throw new ApiError(400, "Withdrawal sudah dibatalkan");

  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const current = await tx.withdrawal.findFirst({ where: { id, userId } });
    if (!current || current.status === "COMPLETED" || current.status === "CANCELLED") {
      throw new ApiError(409, "Withdrawal sudah diproses atau dibatalkan");
    }
    const sourceId = current.accountId ?? input.accountId;
    const legacyDealId = !sourceId ? input.mt5DealId : null;
    const accounts = await tx.tradingAccount.findMany({
      where: {
        userId, projectId: current.projectId,
        ...(sourceId ? { id: sourceId } : legacyDealId ? {
          transactions: { some: { userId, type: "WITHDRAWAL", mt5DealId: legacyDealId, reversals: { none: {} },
            withdrawal: { userId, status: "COMPLETED", amountUSD: current.amountUSD, receivedAmount: null } } },
        } : { isActive: true }),
      },
      take: 2,
    });
    const source = accounts.length === 1 ? accounts[0] : null;
    if (!source) throw new ApiError(400, "Akun sumber withdrawal harus ditentukan");
    const debit = usdToTradingAmount(current.amountUSD, source.currency).neg();
    const brokerMatch = {
      userId, accountId: source.id, type: "WITHDRAWAL" as const, amount: debit, currency: source.currency,
      reversals: { none: {} },
      withdrawal: { userId, status: "COMPLETED" as const, receivedAmount: null },
    };
    const importedDebit = input.mt5DealId ? await tx.accountTransaction.findFirst({
      where: { ...brokerMatch, mt5DealId: input.mt5DealId },
      select: { id: true, occurredAt: true, withdrawalId: true, withdrawal: { select: { completedAt: true } } },
    }) : null;
    if (input.mt5DealId && !importedDebit?.withdrawalId) throw new ApiError(409, "Penarikan MT5 tidak cocok atau sudah direkonsiliasi.");
    if (input.mt5DealId === undefined && await tx.accountTransaction.findFirst({ where: brokerMatch, select: { id: true } })) {
      throw new ApiError(409, "Ada debit penarikan dengan nominal sama. Pilih deal MT5 yang cocok (tautkan ulang dulu jika perlu), atau konfirmasi bahwa ini penarikan berbeda.");
    }
    if (!importedDebit) {
      if (!current.accountId && !source.isActive) throw new ApiError(409, "Pilih akun sumber yang aktif untuk mencatat debit baru.");
      const cash = await tx.accountTransaction.aggregate({ where: { userId, accountId: source.id }, _sum: { amount: true } });
      if (tradingAmountToUsd(cash._sum.amount, source.currency).lt(D(current.amountUSD))) throw new ApiError(400, "Saldo akun sumber tidak mencukupi");
    }
    // historical FX snapshot (immutable once referenced)
    const at = new Date();
    await tx.exchangeRate.create({
      data: { userId, pair: "USDIDR", rate: new Decimal(input.fxRate), at, source: "manual-wd" },
    });
    const updated = await tx.withdrawal.update({
      where: { id },
      data: {
        status: "COMPLETED",
        accountId: source.id,
        fxRate: new Decimal(input.fxRate),
        rateAt: at,
        receivedAmount: new Decimal(input.receivedAmount),
        fees: input.fees !== undefined ? new Decimal(input.fees) : null,
        note: input.note ?? current.note,
        completedAt: importedDebit?.withdrawal?.completedAt ?? importedDebit?.occurredAt ?? at,
      },
    });
    // A confirmed broker match already debited the account.
    if (importedDebit?.withdrawalId) {
      await tx.accountTransaction.update({ where: { id: importedDebit.id, userId }, data: { withdrawalId: id } });
      await tx.withdrawal.update({ where: { id: importedDebit.withdrawalId, userId }, data: { status: "CANCELLED" } });
      await tx.auditLog.create({ data: {
        userId, action: "match-mt5-withdrawal", entity: "Withdrawal", entityId: id,
        after: { ledgerId: importedDebit.id, placeholderId: importedDebit.withdrawalId, allowAccountCorrection: current.accountId === null },
      } });
    } else {
      await tx.accountTransaction.create({ data: {
        userId, accountId: source.id, type: "WITHDRAWAL", amount: debit, currency: source.currency, occurredAt: at,
        note: `WD #${w.id.slice(-6)} — diterima ${input.receivedAmount} IDR @ ${input.fxRate}`, withdrawalId: id,
      } });
    }
    // personal finance income entry (IDR received)
    await tx.financialTransaction.create({
      data: {
        userId,
        kind: "INCOME",
        amount: new Decimal(input.receivedAmount),
        currency: "IDR",
        fxRate: new Decimal(input.fxRate),
        occurredAt: at,
        description: `Hasil withdrawal trading #${w.id.slice(-6)}`,
        withdrawalId: w.id,
      },
    });
    return updated;
  });

  await audit({ userId, action: "complete", entity: "Withdrawal", entityId: id, after: input, req });
  return result;
}

export async function relinkWithdrawalReceipt(userId: string, id: string, dealId: string, expected: Date, accountId?: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const current = await tx.withdrawal.findFirst({ where: { id, userId, status: "COMPLETED", receivedAmount: { not: null } } });
    if (!current?.accountId) throw new ApiError(404, "Penerimaan penarikan tidak ditemukan.");
    if (current.updatedAt.getTime() !== expected.getTime()) throw new ApiError(409, "Tautan sudah berubah. Muat ulang riwayat penarikan.");
    const scope = { userId, accountId: current.accountId, type: "WITHDRAWAL" as const, reversals: { none: {} } };
    const old = await tx.accountTransaction.findFirst({ where: { ...scope, mt5DealId: { not: null }, withdrawalId: id } });
    if (!old) throw new ApiError(409, "Penarikan tidak memiliki tautan penerimaan MT5.");
    const match = await tx.auditLog.findFirst({
      where: { userId, action: "match-mt5-withdrawal", entity: "Withdrawal", entityId: id,
        after: { path: ["ledgerId"], equals: old.id } },
      select: { after: true },
    });
    const binding = match?.after as { placeholderId?: string; allowAccountCorrection?: boolean } | undefined;
    if (!binding?.placeholderId) throw new ApiError(409, "Penarikan tidak memiliki tautan penerimaan MT5.");
    const placeholder = await tx.withdrawal.findFirst({ where: {
      id: binding.placeholderId, userId, accountId: current.accountId, status: "CANCELLED", receivedAmount: null,
    } });
    if (!placeholder) throw new ApiError(409, "Tautan penerimaan MT5 sudah berubah.");
    const targetId = accountId ?? current.accountId;
    if (targetId !== current.accountId && !binding.allowAccountCorrection) throw new ApiError(409, "Akun sumber pengajuan ini tidak dapat diganti.");
    if (targetId === current.accountId && old.mt5DealId === dealId) return current;
    const target = await tx.tradingAccount.findFirst({ where: { id: targetId, userId, projectId: current.projectId } });
    if (!target) throw new ApiError(404, "Akun sumber tidak ditemukan.");
    const next = await tx.accountTransaction.findFirst({
      where: { ...scope, accountId: target.id, mt5DealId: dealId, amount: usdToTradingAmount(current.amountUSD, target.currency).neg(), currency: target.currency,
        withdrawal: { userId, accountId: target.id, status: "COMPLETED", receivedAmount: null } },
      select: { id: true, occurredAt: true, withdrawalId: true, withdrawal: { select: { completedAt: true } } },
    });
    if (!next?.withdrawalId) throw new ApiError(409, "Debit MT5 pengganti tidak cocok atau sudah memiliki penerimaan.");
    await tx.accountTransaction.update({ where: { id: old.id, userId }, data: { withdrawalId: placeholder.id } });
    await tx.withdrawal.update({ where: { id: placeholder.id, userId }, data: { status: "COMPLETED" } });
    await tx.accountTransaction.update({ where: { id: next.id, userId }, data: { withdrawalId: id } });
    await tx.withdrawal.update({ where: { id: next.withdrawalId, userId }, data: { status: "CANCELLED" } });
    await tx.auditLog.create({ data: {
      userId, action: "match-mt5-withdrawal", entity: "Withdrawal", entityId: id,
      before: { ledgerId: old.id, placeholderId: placeholder.id },
      after: { ledgerId: next.id, placeholderId: next.withdrawalId, allowAccountCorrection: binding.allowAccountCorrection === true },
    } });
    return tx.withdrawal.update({ where: { id, userId }, data: {
      accountId: target.id, completedAt: next.withdrawal?.completedAt ?? next.occurredAt,
      updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
    } });
  });
}

export async function cancelWithdrawal(userId: string, id: string, req?: Request) {
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const w = await tx.withdrawal.findFirst({ where: { id, userId } });
    if (!w) throw new ApiError(404, "Withdrawal tidak ditemukan");
    if (w.status === "COMPLETED") throw new ApiError(400, "Withdrawal selesai tidak dapat dibatalkan — buat koreksi");
    return tx.withdrawal.update({ where: { id }, data: { status: "CANCELLED" } });
  });

  await audit({ userId, action: "cancel", entity: "Withdrawal", entityId: id, req });
  return updated;
}

/** Convenience for dashboard: monthly needs in IDR (rule × 12/52 = weekly planning figure). */
export function weeklyNeedsFromMonthly(monthlyIdr: Decimal | null): Decimal | null {
  return monthlyIdr === null ? null : monthlyToWeekly(monthlyIdr);
}
