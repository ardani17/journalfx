import { randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { userTimezone } from "./time";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { audit } from "@/server/audit";
import { D, Decimal } from "@/lib/money";
import { DEBT_PERIODS_PER_YEAR, debtDateKey, debtSchedule, isRecurringDebt, splitDebtPayment, projectRepayment } from "@/lib/finance/debt";
import type { DebtCreateInput, DebtTermsInput } from "@/lib/validation/finance";
import { calendarDayStart, zonedPeriod } from "@/lib/dates";

/** Reversals cancel the original entry in reports, including across date windows. */
export async function effectiveFinancialTransactions(userId: string, db: Prisma.TransactionClient = prisma) {
  const rows = await db.financialTransaction.findMany({ where: { userId } });
  const reversed = new Set(rows.flatMap((r) => r.reversalOfId ? [r.reversalOfId] : []));
  return rows.filter((r) => !r.reversalOfId && !reversed.has(r.id));
}

export async function financialTotals(userId: string) {
  const rows = await effectiveFinancialTransactions(userId);
  const sumKind = (kind: "INCOME" | "EXPENSE") => rows
    .filter((r) => r.kind === kind && r.currency === "IDR")
    .reduce((sum, r) => sum.plus(D(r.amount)), D(0));
  return { income: sumKind("INCOME"), expense: sumKind("EXPENSE") };
}

/* ───────────────────────── Budget & expenses ───────────────────────── */

type Month = { start: Date; end: Date };
const budgetCategories = { categories: { orderBy: { order: "asc" } } } as const;

export async function findMonthlyBudget(userId: string, { start, end }: Month, db: Prisma.TransactionClient = prisma) {
  const where = { userId, isActive: true };
  const exact = await db.budget.findFirst({
    where: { ...where, periodStart: start, periodEnd: end }, include: budgetCategories,
  });
  if (exact) return exact;

  // A monthly window from UTC or another timezone still contains this month's midpoint.
  // ponytail: prefer an exact window; do not merge previously duplicated budgets without review.
  const midpoint = new Date((start.getTime() + end.getTime()) / 2);
  return db.budget.findFirst({
    where: { ...where, periodStart: { lte: midpoint }, periodEnd: { gt: midpoint } },
    orderBy: [{ periodStart: "desc" }, { id: "asc" }], include: budgetCategories,
  });
}

async function previousBudgetCategories(userId: string, start: Date) {
  const previous = await prisma.budget.findFirst({
    where: { userId, isActive: true, periodStart: { lt: start } },
    orderBy: { periodStart: "desc" },
    include: { categories: { where: { userId, isActive: true }, orderBy: { order: "asc" } } },
  });
  return previous?.categories ?? [];
}

async function createMonthlyBudget(userId: string, month: Month, categories: Awaited<ReturnType<typeof previousBudgetCategories>>) {
  try {
    return await prisma.budget.create({
      data: {
        userId,
        periodStart: month.start,
        periodEnd: month.end,
        categories: categories.length
          ? { create: categories.map((c, order) => ({ userId, name: c.name, plannedAmount: c.plannedAmount, order })) }
          : undefined,
      },
      include: budgetCategories,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const created = await findMonthlyBudget(userId, month);
      if (created) return created;
    }
    throw error;
  }
}

export async function ensureCurrentBudget(userId: string, month?: Month) {
  const current = month ?? zonedPeriod("MONTHLY", new Date(), await userTimezone(userId));
  return await findMonthlyBudget(userId, current)
    ?? createMonthlyBudget(userId, current, await previousBudgetCategories(userId, current.start));
}

export async function budgetOverview(userId: string) {
  const month = zonedPeriod("MONTHLY", new Date(), await userTimezone(userId));
  const budget = await ensureCurrentBudget(userId, month);
  const planned = budget.categories
    .filter((c) => c.isActive)
    .reduce((s, c) => s.add(D(c.plannedAmount)), new Decimal(0));
  const rows = (await effectiveFinancialTransactions(userId)).filter((r) =>
    r.currency === "IDR" && r.occurredAt >= month.start && r.occurredAt < month.end);
  const spentByCat = new Map<string | null, Decimal>();
  for (const r of rows.filter((r) => r.kind === "EXPENSE" && !r.debtId)) {
    spentByCat.set(r.categoryId, (spentByCat.get(r.categoryId) ?? D(0)).plus(D(r.amount)));
  }
  const totalSpent = [...spentByCat.values()].reduce((s, v) => s.add(v), new Decimal(0));
  const categories = budget.categories.map((c) => ({
    ...c,
    spent: spentByCat.get(c.id) ?? new Decimal(0),
  }));
  const categorizedActiveSpent = categories
    .filter((c) => c.isActive)
    .reduce((s, c) => s.add(c.spent), new Decimal(0));
  const uncategorizedSpent = Decimal.max(totalSpent.minus(categorizedActiveSpent), 0);
  const livingBuckets = await prisma.financialBucket.findMany({ where: { userId, kind: "LIVING" }, select: { id: true } });
  const livingIds = new Set(livingBuckets.map((b) => b.id));
  const funded = rows.filter((r) => r.kind === "ALLOCATION" && r.bucketId && livingIds.has(r.bucketId))
    .reduce((sum, r) => sum.plus(D(r.amount)), D(0));
  return {
    budget,
    periodStart: month.start,
    planned,
    totalSpent,
    uncategorizedSpent,
    funded,
    coveragePct: planned.isZero() ? 0 : Number(funded.div(planned).times(100).toFixed(1)),
    categories,
  };
}

export async function listActiveBudgetCategories(userId: string) {
  const month = zonedPeriod("MONTHLY", new Date(), await userTimezone(userId));
  let budget = await findMonthlyBudget(userId, month);
  if (!budget) {
    const carry = await previousBudgetCategories(userId, month.start);
    if (!carry.length) return [];
    budget = await createMonthlyBudget(userId, month, carry);
  }
  return budget.categories.filter((c) => c.userId === userId && c.isActive).map(({ id, name }) => ({ id, name }));
}

export async function addCategory(userId: string, name: string, plannedAmount: number | string, req?: Request) {
  const budget = await ensureCurrentBudget(userId);
  const c = await prisma.expenseCategory.create({
    data: {
      userId,
      budgetId: budget.id,
      name,
      plannedAmount: new Decimal(plannedAmount),
      order: budget.categories.length,
    },
  });
  await audit({ userId, action: "create", entity: "ExpenseCategory", entityId: c.id, after: { name, plannedAmount }, req });
  return c;
}

export async function updateCategory(
  userId: string,
  id: string,
  input: { name: string; plannedAmount: number | string },
  req?: Request,
) {
  const existing = await prisma.expenseCategory.findFirst({ where: { id, userId, isActive: true } });
  if (!existing) throw new ApiError(404, "Kategori tidak ditemukan");
  const updated = await prisma.expenseCategory.update({
    where: { id, userId, isActive: true },
    data: {
      name: input.name,
      plannedAmount: new Decimal(input.plannedAmount),
    },
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      throw new ApiError(404, "Kategori tidak ditemukan");
    }
    throw error;
  });
  await audit({
    userId,
    action: "update",
    entity: "ExpenseCategory",
    entityId: existing.id,
    before: { name: existing.name, plannedAmount: existing.plannedAmount.toString() },
    after: { name: updated.name, plannedAmount: updated.plannedAmount.toString() },
    req,
  });
  return updated;
}

export async function removeCategory(userId: string, id: string, req?: Request) {
  const c = await prisma.expenseCategory.findFirst({ where: { id, userId } });
  if (!c) throw new ApiError(404, "Kategori tidak ditemukan");
  await prisma.expenseCategory.update({ where: { id }, data: { isActive: false } });
  await audit({ userId, action: "delete", entity: "ExpenseCategory", entityId: id, req });
}

export async function addFinancialTransaction(
  userId: string,
  input: { kind: "INCOME" | "EXPENSE"; amount: number | string; currency?: string; description?: string; categoryId?: string; occurredAt?: string },
  req?: Request,
) {
  if (input.kind === "INCOME" && input.categoryId) {
    throw new ApiError(400, "Kategori kebutuhan hanya berlaku untuk pengeluaran");
  }
  if (input.currency && input.currency !== "IDR") {
    throw new ApiError(400, "Transaksi keuangan pribadi menggunakan IDR; konversikan nilai aktual terlebih dahulu");
  }
  let occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
  if (!Number.isFinite(occurredAt.getTime())) throw new ApiError(400, "Tanggal transaksi tidak valid");
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(input.occurredAt ?? "");
  if (input.categoryId || dateOnly) {
    const timezone = await userTimezone(userId);
    if (dateOnly) occurredAt = calendarDayStart(occurredAt, timezone);
    if (input.categoryId) {
      const budget = await findMonthlyBudget(userId, zonedPeriod("MONTHLY", occurredAt, timezone));
      if (!budget?.categories.some((c) => c.id === input.categoryId && c.userId === userId && c.isActive)) {
        throw new ApiError(404, "Kategori tidak ditemukan untuk bulan transaksi");
      }
    }
  }
  const tx = await prisma.financialTransaction.create({
    data: {
      userId,
      kind: input.kind,
      amount: new Decimal(input.amount),
      currency: input.currency ?? "IDR",
      description: input.description ?? null,
      categoryId: input.categoryId ?? null,
      occurredAt,
    },
  });
  await audit({ userId, action: "create", entity: "FinancialTransaction", entityId: tx.id, after: input, req });
  return tx;
}

export async function reverseFinancialTransaction(userId: string, id: string, req?: Request) {
  const rev = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const t = await tx.financialTransaction.findFirst({ where: { id, userId } });
    if (!t) throw new ApiError(404, "Transaksi tidak ditemukan");
    if (t.debtId || t.withdrawalId || t.kind === "ALLOCATION") {
      throw new ApiError(400, "Transaksi terhubung memerlukan koreksi pada sumbernya agar ledger tetap konsisten");
    }
    if (t.reversalOfId) throw new ApiError(400, "Baris reversal tidak dapat dibalik lagi");
    const dup = await tx.financialTransaction.findFirst({ where: { reversalOfId: id } });
    if (dup) throw new ApiError(400, "Transaksi sudah dibatalkan");
    // +amount cancels EXPENSE; -amount cancels INCOME
    const signedAmount = t.kind === "EXPENSE" ? D(t.amount).abs() : D(t.amount).abs().neg();
    return tx.financialTransaction.create({
      data: {
        userId,
        kind: "REVERSAL",
        amount: signedAmount,
        currency: t.currency,
        occurredAt: new Date(),
        description: `Pembatalan: ${t.description ?? t.id}`,
        reversalOfId: t.id,
      },
    });
  });
  await audit({ userId, action: "reverse", entity: "FinancialTransaction", entityId: id, req });
  return rev;
}

export async function listFinancialTransactions(userId: string, limit = 100) {
  const rows = await prisma.financialTransaction.findMany({
    where: { userId },
    orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
    take: limit,
    include: { category: { select: { name: true } } },
  });
  const rowIds = rows.map((r) => r.id);
  const reversalTargetIds = [...new Set(rows.flatMap((r) => (r.reversalOfId ? [r.reversalOfId] : [])))];
  const bucketIds = [...new Set(rows.flatMap((r) => (r.bucketId ? [r.bucketId] : [])))];

  const [reversals, targets, buckets] = await Promise.all([
    rowIds.length > 0
      ? prisma.financialTransaction.findMany({
          where: { userId, reversalOfId: { in: rowIds } },
          select: { reversalOfId: true },
        })
      : Promise.resolve([]),
    reversalTargetIds.length > 0
      ? prisma.financialTransaction.findMany({
          where: { userId, id: { in: reversalTargetIds } },
          select: { id: true, kind: true },
        })
      : Promise.resolve([]),
    bucketIds.length > 0
      ? prisma.financialBucket.findMany({
          where: { userId, id: { in: bucketIds } },
          select: { id: true, name: true },
        })
      : Promise.resolve([]),
  ]);

  const reversed = new Set(reversals.map((r) => r.reversalOfId));
  const targetKindMap = new Map(targets.map((t) => [t.id, t.kind]));
  const bucketNameMap = new Map(buckets.map((b) => [b.id, b.name]));

  return rows.map((r) => ({
    ...r,
    reversed: reversed.has(r.id),
    reversedKind: r.reversalOfId ? (targetKindMap.get(r.reversalOfId) ?? null) : null,
    bucketName: r.bucketId ? (bucketNameMap.get(r.bucketId) ?? null) : null,
  }));
}

/* ───────────────────────── Debts ───────────────────────── */

export async function listDebts(userId: string, fullHistory = false) {
  const debts = await prisma.debt.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    include: {
      payments: {
        where: { userId, reversalOfId: null },
        orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      },
    },
  });
  const allPaymentIds = debts.flatMap((d) => d.payments.map((p) => p.id));
  const reversals = allPaymentIds.length > 0
    ? await prisma.debtPayment.findMany({
        where: { userId, reversalOfId: { in: allPaymentIds } },
        select: { reversalOfId: true },
      })
    : [];
  const reversedIds = new Set(reversals.map((r) => r.reversalOfId));
  return debts.map((debt) => {
    const annotated = debt.payments.map((payment) => ({
      ...payment,
      reversed: reversedIds.has(payment.id),
    }));
    const active = annotated.filter((p) => !p.reversed);
    return {
      ...debt,
      payments: fullHistory ? annotated : (active.length ? active : annotated).slice(0, 5),
      activePaymentsCount: active.length,
      canDelete: annotated.length === 0,
    };
  });
}

export function serializeDebt<T extends { dueDate: Date | null }>(debt: T) {
  return { ...debt, dueDate: debtDateKey(debt.dueDate) };
}

function debtTermsData(input: Partial<DebtTermsInput>) {
  return {
    repaymentMode: input.repaymentMode ?? null,
    interestRate: input.interestRate == null ? null : D(input.interestRate),
    installmentAmount: input.installmentAmount == null ? null : D(input.installmentAmount),
    installmentFreq: input.installmentFreq ?? null,
    dueDate: input.dueDate ? new Date(input.dueDate) : null,
  };
}

export async function createDebt(userId: string, input: DebtCreateInput, req?: Request) {
  const d = await prisma.debt.create({
    data: {
      userId,
      name: input.name,
      creditor: input.creditor ?? null,
      principalOriginal: new Decimal(input.principalOriginal),
      principalRemaining: new Decimal(input.principalOriginal),
      ...debtTermsData(input),
      dueDay: input.dueDay ?? null,
      startDate: input.startDate ? new Date(input.startDate) : null,
      notes: input.notes ?? null,
    },
  });
  await audit({ userId, action: "create", entity: "Debt", entityId: d.id, after: input, req });
  return d;
}

export async function updateDebtTerms(userId: string, debtId: string, input: DebtTermsInput, req?: Request) {
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const debt = await tx.debt.findUnique({ where: { id: debtId, userId } });
    if (!debt) throw new ApiError(404, "Hutang tidak ditemukan");

    const keepsDueDay = input.repaymentMode === "recurring"
      && (input.installmentFreq === "weekly" || input.installmentFreq === "monthly")
      && input.installmentFreq === debtSchedule(debt);
    const nextDueDay = input.dueDay !== undefined
      ? (input.repaymentMode === "recurring" && input.installmentFreq === "monthly" ? input.dueDay : null)
      : (keepsDueDay ? debt.dueDay : null);

    return tx.debt.update({
      where: { id: debtId, userId },
      data: {
        ...debtTermsData(input),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.creditor !== undefined ? { creditor: input.creditor } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        dueDay: nextDueDay,
      },
    });
  });

  await audit({ userId, action: "update", entity: "Debt", entityId: debtId, after: input, req });
  return updated;
}

export async function deleteDebt(userId: string, debtId: string, req?: Request) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const debt = await tx.debt.findFirst({
      where: { id: debtId, userId },
      include: { payments: { select: { id: true }, take: 1 } },
    });
    if (!debt) throw new ApiError(404, "Hutang tidak ditemukan");
    if (debt.payments.length > 0) {
      throw new ApiError(400, "Hutang dengan riwayat pembayaran tidak dapat dihapus");
    }
    await tx.debt.delete({ where: { id: debtId } });
  });
  await audit({ userId, action: "delete", entity: "Debt", entityId: debtId, req });
  return { deleted: true };
}

export async function reverseDebtPayment(userId: string, debtId: string, paymentId: string, req?: Request, cashflowId?: string) {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const debt = await tx.debt.findFirst({ where: { id: debtId, userId } });
    if (!debt) throw new ApiError(404, "Hutang tidak ditemukan");
    const payment = await tx.debtPayment.findFirst({ where: { id: paymentId, debtId, userId } });
    if (!payment) throw new ApiError(404, "Pembayaran hutang tidak ditemukan");
    if (payment.reversalOfId) throw new ApiError(400, "Baris pembatalan tidak dapat dibalik lagi");
    const existingRev = await tx.debtPayment.findFirst({ where: { reversalOfId: paymentId } });
    if (existingRev) throw new ApiError(400, "Pembayaran ini sudah dibatalkan");

    const unclear = (details?: unknown) => new ApiError(409, "Pasangan arus kas pembayaran ini tidak dapat dipastikan; tinjau riwayat pembayaran sebelum membatalkan", details);
    const source = {
      userId, debtId, kind: "EXPENSE" as const, reversalOfId: null,
      occurredAt: payment.paidAt, amount: payment.totalAmount,
    };
    let linkedTx;
    if (payment.financialTransactionId) {
      if (cashflowId && cashflowId !== payment.financialTransactionId) throw unclear();
      linkedTx = await tx.financialTransaction.findFirst({ where: { ...source, id: payment.financialTransactionId } });
    } else {
      const matching = { ...source, createdAt: payment.createdAt };
      const candidates = await tx.financialTransaction.findMany({
        where: matching,
        orderBy: { id: "asc" },
        select: { id: true, description: true, currency: true, amount: true },
      });
      const claimed = new Set((await tx.debtPayment.findMany({
        where: { financialTransactionId: { in: candidates.map(({ id }) => id) } },
        select: { financialTransactionId: true },
      })).map(({ financialTransactionId }) => financialTransactionId));
      const available = candidates.filter(({ id }) => !claimed.has(id));
      // Do not offer a manual choice when the available descriptions do not distinguish the rows.
      const labels = new Map<string, number>();
      for (const { description } of available) if (description) labels.set(description, (labels.get(description) ?? 0) + 1);
      const identifiable = available.length > 1 ? available.filter(({ description }) => description && labels.get(description) === 1) : [];
      linkedTx = cashflowId ? identifiable.find(({ id }) => id === cashflowId) : available.length === 1 ? available[0] : undefined;
      if (!linkedTx) throw unclear(cashflowId ? undefined : {
        cashflowCandidates: identifiable.map(({ id, description, currency }) => ({ id, description, currency })),
      });
      if (!cashflowId && await tx.debtPayment.findFirst({
        where: { id: { not: payment.id }, userId, debtId, paidAt: payment.paidAt, totalAmount: payment.totalAmount, createdAt: payment.createdAt, reversalOfId: null, financialTransactionId: null },
        select: { id: true },
      })) throw unclear();
    }
    if (!linkedTx) throw unclear();
    const cashflowReversal = await tx.financialTransaction.findFirst({
      where: { reversalOfId: linkedTx.id }, select: { userId: true, debtId: true, kind: true },
    });
    // Old standalone reversals were not linked to a debt. Never reuse a debt-side correction.
    if (cashflowReversal && (cashflowReversal.userId !== userId || cashflowReversal.debtId || cashflowReversal.kind !== "REVERSAL")) {
      throw unclear();
    }
    if (!payment.financialTransactionId) {
      await tx.debtPayment.update({ where: { id: payment.id }, data: { financialTransactionId: linkedTx.id } });
    }

    const reversal = await tx.debtPayment.create({
      data: {
        userId,
        debtId,
        paidAt: new Date(),
        totalAmount: D(payment.totalAmount).neg(),
        interestPortion: D(payment.interestPortion).neg(),
        feePortion: D(payment.feePortion).neg(),
        principalPortion: D(payment.principalPortion).neg(),
        note: `Pembatalan pembayaran ${payment.id.slice(-6)}`,
        reversalOfId: payment.id,
      },
    });

    const restoredRemaining = Decimal.min(
      D(debt.principalOriginal),
      D(debt.principalRemaining).plus(D(payment.principalPortion)),
    );
    const stillPaid = restoredRemaining.lte(0);
    const updatedDebt = await tx.debt.update({
      where: { id: debtId },
      data: {
        principalRemaining: restoredRemaining,
        status: stillPaid ? "PAID" : "ACTIVE",
        paidOffAt: stillPaid ? debt.paidOffAt : null,
      },
    });

    if (!cashflowReversal) {
      await tx.financialTransaction.create({
        data: {
          userId,
          kind: "REVERSAL",
          amount: D(linkedTx.amount).abs(),
          currency: linkedTx.currency,
          occurredAt: reversal.paidAt,
          description: `Pembatalan pembayaran hutang: ${debt.name}`,
          debtId,
          reversalOfId: linkedTx.id,
        },
      });
    }

    return { debt: updatedDebt, reversal };
  });

  await audit({ userId, action: "reverse", entity: "DebtPayment", entityId: paymentId, after: cashflowId ? { cashflowId } : undefined, req });
  return result;
}

export async function payDebt(
  userId: string,
  debtId: string,
  input: { totalAmount: number; interestPortion: number; feePortion: number; paidAt?: string; note?: string },
  req?: Request,
) {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const debt = await tx.debt.findFirst({ where: { id: debtId, userId } });
    if (!debt) throw new ApiError(404, "Hutang tidak ditemukan");
    if (debt.status === "PAID") throw new ApiError(400, "Hutang sudah lunas");
    if (debt.interestRate !== null && D(debt.interestRate).isZero() && input.interestPortion > 0) {
      throw new ApiError(400, "Hutang ini dicatat tanpa bunga");
    }

    if (D(input.totalAmount).minus(input.interestPortion).minus(input.feePortion).gt(D(debt.principalRemaining))) {
      throw new ApiError(400, "Pembayaran pokok melebihi sisa hutang");
    }
    if (D(input.interestPortion).plus(input.feePortion).gt(input.totalAmount)) {
      throw new ApiError(400, "Porsi bunga dan biaya melebihi pembayaran");
    }
    const split = splitDebtPayment({
      totalAmount: input.totalAmount,
      interestPortion: input.interestPortion,
      feePortion: input.feePortion,
      principalRemaining: debt.principalRemaining,
    });

    const paidAt = input.paidAt ? new Date(input.paidAt) : new Date();
    const cashflow = await tx.financialTransaction.create({
      data: {
        userId,
        kind: "EXPENSE",
        amount: split.totalAmount,
        description: `Pembayaran hutang: ${debt.name}`,
        debtId,
        occurredAt: paidAt,
      },
    });
    const payment = await tx.debtPayment.create({
      data: {
        userId,
        debtId,
        paidAt,
        financialTransactionId: cashflow.id,
        totalAmount: split.totalAmount,
        interestPortion: split.interestPortion,
        feePortion: split.feePortion,
        principalPortion: split.principalPortion,
        note: input.note ?? null,
      },
    });
    const updated = await tx.debt.update({
      where: { id: debtId },
      data: {
        principalRemaining: split.remainingAfter,
        status: split.paidOff ? "PAID" : "ACTIVE",
        paidOffAt: split.paidOff ? new Date() : null,
      },
    });
    return { payment, debt: updated };
  });

  await audit({ userId, action: "create", entity: "DebtPayment", entityId: result.payment.id, after: input, req });
  return result;
}

export function debtProjection(debt: {
  principalRemaining: Decimal;
  installmentAmount: Decimal | null;
  installmentFreq: string | null;
  interestRate: Decimal | null;
  repaymentMode: string | null;
}) {
  const schedule = debtSchedule(debt);
  if (!isRecurringDebt(schedule)) return null;

  const projection = projectRepayment({
    principalRemaining: debt.principalRemaining,
    installmentAmount: debt.installmentAmount,
    periodsPerYear: DEBT_PERIODS_PER_YEAR[schedule],
    annualInterestRatePct: debt.interestRate,
  });
  if (!projection.complete || !projection.periods) return projection;

  const unit = { weekly: "minggu", monthly: "bulan", yearly: "tahun" }[schedule];
  return { ...projection, note: `Lunas dalam ${projection.periods} ${unit} (estimasi)` };
}

/* ───────────────────────── Buckets & allocation ───────────────────────── */

export async function listBucketsWithAllocated(userId: string) {
  const project = await prisma.project.findFirst({ where: { userId, isActive: true } });
  if (!project) throw new ApiError(404, "Project belum ada");
  const buckets = await prisma.financialBucket.findMany({
    where: { userId, isActive: true, projectId: project.id },
    orderBy: { priority: "asc" },
    include: { allocations: { select: { amount: true } } },
  });
  return buckets.map((b) => ({
    id: b.id,
    kind: b.kind,
    name: b.name,
    priority: b.priority,
    targetPercent: b.targetPercent?.toString() ?? null,
    allocated: b.allocations.reduce((s, a) => s.add(D(a.amount)), new Decimal(0)).toString(),
  }));
}

/**
 * Allocate received withdrawal cash, expressed in USD at receipt FX, into buckets.
 * Financial transactions retain the IDR value and historical FX for coverage.
 */
export async function allocateProfit(
  userId: string,
  input: { periodStart: string; periodEnd: string; amount: number; note?: string },
  req?: Request,
) {
  const project = await prisma.project.findFirst({ where: { userId, isActive: true } });
  if (!project) throw new ApiError(404, "Project belum ada");
  const amount = D(input.amount);
  if (amount.lte(0)) throw new ApiError(400, "Jumlah alokasi harus positif");

  const buckets = await prisma.financialBucket.findMany({
    where: { userId, projectId: project.id, isActive: true },
    orderBy: { priority: "asc" },
  });
  const withPercent = buckets.filter((b) => b.targetPercent && D(b.targetPercent).gt(0));
  const pctSum = withPercent.reduce((s, b) => s.add(D(b.targetPercent)), new Decimal(0));
  if (!pctSum.eq(100)) {
    throw new ApiError(400, `Total targetPercent bucket harus 100% (sekarang ${pctSum.toFixed(2)}%)`);
  }

  const results = await prisma.$transaction(async (tx) => {
    // Serialize competing allocations for this user, including overlapping periods.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    const completed = await tx.withdrawal.findMany({ where: { userId, projectId: project.id, status: "COMPLETED" }, select: { id: true } });
    const income = await tx.financialTransaction.findMany({
      where: { userId, kind: "INCOME", withdrawalId: { in: completed.map((w) => w.id) }, currency: "IDR" },
    });
    let receivedUsd = D(0);
    let receivedIdr = D(0);
    for (const receipt of income) {
      if (!receipt.fxRate || D(receipt.fxRate).lte(0)) continue;
      receivedUsd = receivedUsd.plus(D(receipt.amount).div(D(receipt.fxRate)));
      receivedIdr = receivedIdr.plus(D(receipt.amount));
    }
    const priorRows = await tx.financialAllocation.findMany({
      where: { userId, bucket: { projectId: project.id }, reversedById: null },
      select: { financialTxId: true, amount: true },
    });
    if (priorRows.some((r) => !r.financialTxId)) {
      throw new ApiError(400, "Alokasi lama belum memiliki rekonsiliasi penerimaan IDR — koreksi data lama terlebih dahulu");
    }
    const allocatedIdr = await tx.financialTransaction.aggregate({
      where: { userId, id: { in: priorRows.flatMap((r) => r.financialTxId ? [r.financialTxId] : []) } }, _sum: { amount: true },
    });
    const available = priorRows.reduce((balance, row) => balance.minus(row.amount), receivedUsd);
    if (amount.gt(available) || receivedUsd.lte(0)) {
      throw new ApiError(400, `Alokasi melebihi dana withdrawal yang sudah diterima dan belum dialokasikan (${Decimal.max(available, 0).toFixed(2)} USD)`);
    }
    const remainingIdr = Decimal.max(receivedIdr.minus(D(allocatedIdr._sum.amount)), 0);
    const rate = remainingIdr.div(available);
    const allocationIdr = amount.times(rate).toDecimalPlaces(2, Decimal.ROUND_DOWN);
    let remainingAllocationIdr = allocationIdr;
    let remaining = amount;
    const occurredAt = new Date();
    const sourcePeriodStart = new Date(input.periodStart);
    const sourcePeriodEnd = new Date(input.periodEnd);
    const shares = withPercent.map((bucket, index) => {
      const last = index === withPercent.length - 1;
      const share = last ? remaining : amount.times(D(bucket.targetPercent)).div(100).toDecimalPlaces(2, Decimal.ROUND_DOWN);
      remaining = remaining.minus(share);
      const shareIdr = last ? remainingAllocationIdr : share.times(rate).toDecimalPlaces(2, Decimal.ROUND_DOWN);
      remainingAllocationIdr = remainingAllocationIdr.minus(shareIdr);
      return { bucketId: bucket.id, amount: share, shareIdr, financialTxId: randomUUID() };
    });
    await tx.financialTransaction.createMany({
      data: shares.map(({ bucketId, shareIdr, financialTxId }) => ({
        id: financialTxId, userId, kind: "ALLOCATION", bucketId, amount: shareIdr,
        currency: "IDR", fxRate: rate, occurredAt, description: input.note ?? "Alokasi dana withdrawal diterima",
      })),
    });
    await tx.financialAllocation.createMany({
      data: shares.map(({ bucketId, amount, financialTxId }) => ({
        userId, bucketId, amount, financialTxId, sourcePeriodStart, sourcePeriodEnd,
      })),
    });
    return shares.map(({ bucketId, amount }) => ({ bucketId, amount }));
  });

  await audit({ userId, action: "create", entity: "FinancialAllocation", after: { ...input, shares: results.map((r) => ({ ...r, amount: r.amount.toString() })) }, req });
  return results;
}

export async function listAllocations(userId: string) {
  return prisma.financialAllocation.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { bucket: { select: { name: true, kind: true } } },
  });
}

export async function updateBucketPercentages(userId: string, entries: { id: string; targetPercent: number }[]) {
  const project = await prisma.project.findFirst({ where: { userId, isActive: true } });
  if (!project) throw new ApiError(404, "Project belum ada");
  const buckets = await prisma.financialBucket.findMany({ where: { userId, projectId: project.id, isActive: true } });
  if (new Set(entries.map((e) => e.id)).size !== entries.length || entries.length !== buckets.length ||
      entries.some((e) => !buckets.some((b) => b.id === e.id))) throw new ApiError(400, "Daftar bucket tidak valid");
  if (!entries.reduce((sum, e) => sum.plus(e.targetPercent), D(0)).eq(100)) {
    throw new ApiError(400, "Total target bucket harus 100%");
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
    await Promise.all(entries.map(({ id, targetPercent }) => tx.financialBucket.update({
      where: { id },
      data: { targetPercent: D(targetPercent) },
    })));
  });
  await audit({ userId, action: "update", entity: "FinancialBucket", after: entries });
}
