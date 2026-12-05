import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { addCategory, addFinancialTransaction, createDebt, deleteDebt, ensureCurrentBudget, financialTotals, listActiveBudgetCategories, listDebts, payDebt, reverseDebtPayment, serializeDebt, updateDebtTerms } from "@/server/services/finance";
import { markAllRead, refreshNotifications } from "@/server/services/reviews";

vi.mock("@/server/services/risk", () => ({ riskStatus: async () => ({ breaches: [] }) }));
vi.mock("@/server/services/notify-channels", () => ({ dispatchNotification: async () => undefined }));

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("PostgreSQL debt terms", () => {
  const fixtureIds: string[] = [];

  beforeAll(() => {
    if (existsSync(".env")) process.loadEnvFile(".env");
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    if (fixtureIds.length) {
      await prisma.$transaction([
        prisma.auditLog.deleteMany({ where: { userId: { in: fixtureIds } } }),
        prisma.user.deleteMany({ where: { id: { in: fixtureIds } } }),
      ]);
    }
    await prisma.$disconnect();
  });

  async function newOwner() {
    const key = randomUUID();
    const user = await prisma.user.create({
      data: { email: `qa-debt-${key}@example.invalid`, name: "Temporary debt QA", googleSubject: `qa-debt-${key}`, timezone: "Asia/Jakarta" },
    });
    fixtureIds.push(user.id);
    return user.id;
  }

  it("reuses the same monthly budget across concurrent first visits", async () => {
    const userId = await newOwner();
    const budgets = await Promise.all(Array.from({ length: 4 }, () => ensureCurrentBudget(userId)));
    expect(new Set(budgets.map(({ id }) => id)).size).toBe(1);
    expect(await prisma.budget.count({ where: { userId } })).toBe(1);
  });

  it("carries categories on a cashflow-first visit and only accepts categories from the transaction month", async () => {
    const userId = await newOwner();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T00:00:00Z"));
    expect(await listActiveBudgetCategories(userId)).toEqual([]);
    expect(await prisma.budget.count({ where: { userId } })).toBe(0);
    const previous = await addCategory(userId, "Dapur", 250_000);

    vi.setSystemTime(new Date("2026-11-30T17:01:00Z"));
    const lists = await Promise.all(Array.from({ length: 4 }, () => listActiveBudgetCategories(userId)));
    const [current] = lists[0]!;
    expect(current).toMatchObject({ name: "Dapur" });
    expect(current?.id).not.toBe(previous.id);
    expect(lists.every((options) => options[0]?.id === current?.id)).toBe(true);
    expect(await prisma.budget.count({ where: { userId } })).toBe(2);

    const expense = { kind: "EXPENSE", amount: 50_000 } as const;
    await expect(addFinancialTransaction(userId, { ...expense, categoryId: previous.id })).rejects.toMatchObject({ status: 404 });
    await expect(addFinancialTransaction(userId, { ...expense, categoryId: previous.id, occurredAt: "2026-11-30T16:59:59Z" }))
      .resolves.toMatchObject({ categoryId: previous.id });
    const exact = await addFinancialTransaction(userId, { ...expense, amount: "80000000000000.01", categoryId: current!.id, occurredAt: "2026-12-01" });
    expect(exact).toMatchObject({ categoryId: current!.id, occurredAt: new Date("2026-11-30T17:00:00.000Z") });
    expect(exact.amount.toString()).toBe("80000000000000.01");
  });

  it("keeps the existing monthly budget when an account changes timezone", async () => {
    const userId = await newOwner();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T00:00:00Z"));
    await prisma.user.update({ where: { id: userId }, data: { timezone: "UTC" } });
    const category = await addCategory(userId, "Dapur", 250_000);
    await prisma.user.update({ where: { id: userId }, data: { timezone: "Asia/Jakarta" } });
    expect(await listActiveBudgetCategories(userId)).toEqual([{ id: category.id, name: "Dapur" }]);
    expect(await prisma.budget.count({ where: { userId } })).toBe(1);
  });

  it("records a flexible interest-free debt from partial payment through payoff", async () => {
    const userId = await newOwner();
    const debt = await createDebt(userId, { name: "Hutang pribadi", principalOriginal: 1250, repaymentMode: "flexible", interestRate: 0 });
    expect(serializeDebt(debt)).toMatchObject({ repaymentMode: "flexible", dueDate: null, installmentFreq: null });
    await expect(payDebt(userId, debt.id, { totalAmount: 410, interestPortion: 1, feePortion: 0 })).rejects.toMatchObject({ status: 400 });

    const partial = await payDebt(userId, debt.id, { totalAmount: 510, interestPortion: 0, feePortion: 10 });
    expect(partial.payment.principalPortion.toString()).toBe("500");
    expect(partial.debt.principalRemaining.toString()).toBe("750");
    expect(partial.debt.status).toBe("ACTIVE");

    const payoff = await payDebt(userId, debt.id, { totalAmount: 750, interestPortion: 0, feePortion: 0 });
    expect(payoff.debt.status).toBe("PAID");
    expect(payoff.debt.principalRemaining.toString()).toBe("0");
    expect(await prisma.financialTransaction.count({ where: { userId, debtId: debt.id } })).toBe(2);
  });

  it("edits legacy terms only for the owner and keeps the existing balance and ledger", async () => {
    const [userId, otherId] = await Promise.all([newOwner(), newOwner()]);
    const debt = await createDebt(userId, { name: "Hutang lama", principalOriginal: 3000, installmentFreq: "monthly", installmentAmount: 1200, dueDay: 25 });
    const { payment } = await payDebt(userId, debt.id, { totalAmount: 1200, interestPortion: 200, feePortion: 0 });
    const monthly = await updateDebtTerms(userId, debt.id, { repaymentMode: "recurring", installmentFreq: "monthly", interestRate: 10 });
    expect(monthly.dueDay).toBe(25);

    const terms = { repaymentMode: "one_time", dueDate: "2028-02-29", interestRate: 0 } as const;
    await expect(updateDebtTerms(otherId, debt.id, terms)).rejects.toMatchObject({ status: 404 });
    expect(serializeDebt(await updateDebtTerms(userId, debt.id, terms))).toMatchObject({
      repaymentMode: "one_time", dueDate: "2028-02-29", dueDay: null, installmentFreq: null, installmentAmount: null,
    });
    const [stored] = await listDebts(userId);
    expect(stored?.principalOriginal.toString()).toBe("3000");
    expect(stored?.principalRemaining.toString()).toBe("2000");
    expect(stored?.payments.map((entry) => entry.id)).toEqual([payment.id]);

    const legacyWeekly = await createDebt(userId, { name: "Mingguan lama", principalOriginal: 3000, installmentFreq: "weekly", dueDay: 17 });
    expect(await updateDebtTerms(userId, legacyWeekly.id, {
      repaymentMode: "recurring", installmentFreq: "weekly", interestRate: null, creditor: "Kreditor baru",
    })).toMatchObject({ dueDay: 17, creditor: "Kreditor baru" });
  });

  it("reminds only for active dated obligations in the local window, once per occurrence", async () => {
    const userId = await newOwner();
    const payoff = { name: "Pelunasan", principalOriginal: 2000, repaymentMode: "one_time", interestRate: 0 } as const;
    const annual = { name: "Tahunan", principalOriginal: 2000, repaymentMode: "recurring", installmentFreq: "yearly", installmentAmount: 1000 } as const;
    const once = await createDebt(userId, { ...payoff, dueDate: "2027-01-02" });
    const yearly = await createDebt(userId, { ...annual, dueDate: "2026-01-02" });
    await createDebt(userId, { ...payoff, dueDate: "2027-01-03" });
    await createDebt(userId, { ...payoff, dueDate: "2026-12-29" });
    await createDebt(userId, annual);
    await createDebt(userId, { ...payoff, repaymentMode: "flexible" });
    const paid = await createDebt(userId, { ...payoff, dueDate: "2027-01-02" });
    await payDebt(userId, paid.id, { totalAmount: 2000, interestPortion: 0, feePortion: 0 });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T17:05:00Z"));
    await Promise.all([refreshNotifications(userId), refreshNotifications(userId)]);
    await markAllRead(userId);
    await refreshNotifications(userId);

    const reminders = await prisma.notification.findMany({ where: { userId, kind: "debt" } });
    expect(reminders.map(({ link }) => link).sort()).toEqual([`/debts#debt-${once.id}`, `/debts#debt-${yearly.id}`].sort());
    expect(reminders.every(({ readAt }) => readAt !== null)).toBe(true);
  });

  it("reminds about a monthly due day without an installment amount", async () => {
    const userId = await newOwner();
    const debt = await createDebt(userId, { name: "Cicilan bulanan", principalOriginal: 3000, repaymentMode: "recurring", installmentFreq: "monthly", dueDay: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-30T00:00:00Z"));
    await Promise.all([refreshNotifications(userId), refreshNotifications(userId)]);
    await markAllRead(userId);
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    await refreshNotifications(userId);
    const reminders = await prisma.notification.findMany({ where: { userId, kind: "debt" } });
    expect(reminders.map(({ id }) => id)).toEqual([`debt-due:${debt.id}:2027-01-01`]);
    expect(reminders[0]?.readAt).not.toBeNull();
  });

  it("reverses the exact cashflow entry and preserves debt payment history", async () => {
    const [userId, otherId] = await Promise.all([newOwner(), newOwner()]);
    const debt = await createDebt(userId, { name: "Pinjaman Uji", principalOriginal: 1_000_000, repaymentMode: "flexible", interestRate: 0 });
    const input = { totalAmount: 500_000, interestPortion: 0, feePortion: 0, paidAt: "2026-12-01" };
    const partial = await payDebt(userId, debt.id, input);
    const payoff = await payDebt(userId, debt.id, input);
    expect(payoff.debt.status).toBe("PAID");

    await expect(reverseDebtPayment(otherId, debt.id, partial.payment.id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteDebt(userId, debt.id)).rejects.toMatchObject({ status: 400 });
    expect((await financialTotals(userId)).expense.toNumber()).toBe(1_000_000);

    const revPartial = await reverseDebtPayment(userId, debt.id, partial.payment.id);
    expect(revPartial.debt.status).toBe("ACTIVE");
    expect(revPartial.debt.principalRemaining.toNumber()).toBe(500_000);
    expect((await financialTotals(userId)).expense.toNumber()).toBe(500_000);
    expect(await prisma.financialTransaction.findFirst({ where: { userId, kind: "REVERSAL" } }))
      .toMatchObject({ reversalOfId: partial.payment.financialTransactionId });

    expect((await listDebts(userId))[0]?.payments.map(({ id }) => id)).toEqual([payoff.payment.id]);
    expect((await listDebts(userId, true))[0]?.payments).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: partial.payment.id, reversed: true }),
      expect.objectContaining({ id: payoff.payment.id, reversed: false }),
    ]));
    const revPayoff = await reverseDebtPayment(userId, debt.id, payoff.payment.id);
    expect(revPayoff.debt.principalRemaining.toNumber()).toBe(1_000_000);
    expect((await financialTotals(userId)).expense.toNumber()).toBe(0);

    await expect(deleteDebt(userId, debt.id)).rejects.toMatchObject({ status: 400 });
    expect(await prisma.debtPayment.count({ where: { debtId: debt.id } })).toBe(4);
  });

  it("reverses one exact legacy pair even when another payment has the same date and amount", async () => {
    const userId = await newOwner();
    const debt = await createDebt(userId, { name: "Pinjaman lama", principalOriginal: 300 });
    const input = { totalAmount: 100, interestPortion: 0, feePortion: 0, paidAt: "2026-11-25" };
    const { payment: first } = await payDebt(userId, debt.id, input);
    const { payment: second } = await payDebt(userId, debt.id, input);
    const legacyCreatedAt = new Date("2026-11-26T00:00:00Z");
    await prisma.$transaction([
      prisma.debtPayment.update({ where: { id: first.id }, data: { financialTransactionId: null, createdAt: legacyCreatedAt } }),
      prisma.financialTransaction.update({ where: { id: first.financialTransactionId! }, data: { createdAt: legacyCreatedAt } }),
    ]);

    await reverseDebtPayment(userId, debt.id, first.id);
    expect(await prisma.debtPayment.findUnique({ where: { id: first.id } })).toMatchObject({ financialTransactionId: first.financialTransactionId });
    expect(await prisma.financialTransaction.findMany({ where: { userId, kind: "REVERSAL" } }))
      .toMatchObject([{ reversalOfId: first.financialTransactionId }]);
    expect((await financialTotals(userId)).expense.toNumber()).toBe(second.totalAmount.toNumber());
  });

  it("reconciles distinguishable legacy entries only after explicit confirmation", async () => {
    const userId = await newOwner();
    const debt = await createDebt(userId, { name: "Pinjaman lama", principalOriginal: 300 });
    const input = { totalAmount: 100, interestPortion: 0, feePortion: 0, paidAt: "2026-11-25" };
    const { payment: first } = await payDebt(userId, debt.id, input);
    const { payment: second } = await payDebt(userId, debt.id, input);
    const createdAt = new Date("2026-11-26T00:00:00Z");
    const firstId = first.financialTransactionId!;
    const secondId = second.financialTransactionId!;
    await prisma.$transaction([
      prisma.debtPayment.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { financialTransactionId: null, createdAt } }),
      prisma.financialTransaction.updateMany({ where: { id: { in: [firstId, secondId] } }, data: { createdAt } }),
    ]);
    await expect(reverseDebtPayment(userId, debt.id, first.id, undefined, firstId)).rejects.toMatchObject({ status: 409 });
    await prisma.financialTransaction.update({ where: { id: firstId }, data: { description: "Nama pinjaman sebelum diedit" } });
    await expect(reverseDebtPayment(userId, debt.id, first.id)).rejects.toMatchObject({
      status: 409, details: { cashflowCandidates: expect.arrayContaining([{ id: firstId, description: "Nama pinjaman sebelum diedit", currency: "IDR" }]) },
    });
    expect((await financialTotals(userId)).expense.toNumber()).toBe(200);
    await reverseDebtPayment(userId, debt.id, first.id, undefined, firstId);
    await reverseDebtPayment(userId, debt.id, second.id);
    expect(await prisma.debtPayment.findUnique({ where: { id: first.id } })).toMatchObject({ financialTransactionId: firstId });
    expect(await prisma.debtPayment.findUnique({ where: { id: second.id } })).toMatchObject({ financialTransactionId: secondId });
    expect((await financialTotals(userId)).expense.toNumber()).toBe(0);
  });
});
