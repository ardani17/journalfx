import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { audit } from "@/server/audit";
import { tradingAmountToUsd } from "@/lib/money";
import { parseMt5Report, type CashflowDecision } from "@/server/mt5-report";
import { requireActiveAccount } from "./accounts";
import { createTradeEntry, findInstrumentBySymbol, lockTradeWrites, raiseInstrumentPricePrecision, recordTradeExecution } from "./trades";

export interface PendingCashflow {
  dealId: string;
  type: "DEPOSIT" | "WITHDRAWAL";
  amount: string;
  currency: string;
  occurredAt: string;
  comment: string;
  conflict?: string;
  candidates: { id: string; occurredAt: string; note: string | null; linked: boolean }[];
}

export interface ImportReport {
  imported: number;
  duplicates: number;
  reconciled: number;
  depositsImported: number;
  withdrawalsImported: number;
  cashflowDuplicates: number;
  cashflowsLinked: number;
  pendingCashflows: PendingCashflow[];
  feesImported: number;
  feeDuplicates: number;
  skipped: number;
  errors: string[];
  registeredSymbols: string[];
}

export async function importStatement(
  userId: string,
  accountId: string,
  bytes: Buffer,
  req?: Request,
  decisions?: CashflowDecision[],
): Promise<ImportReport> {
  const account = await requireActiveAccount(userId, accountId);
  const { currency, positions, cashflows, fees, errors } = await parseMt5Report(bytes);
  if (currency !== account.currency) {
    throw new ApiError(400, `Mata uang laporan MT5 (${currency}) berbeda dengan akun tujuan (${account.currency}).`);
  }
  const selected = decisions && new Map(decisions.map(({ dealId, ledgerId }) => [dealId, ledgerId]));
  const counts = new Map<string, number>();
  for (const { dealId } of [...cashflows, ...fees]) counts.set(dealId, (counts.get(dealId) ?? 0) + 1);
  const cashflowIds = new Set(cashflows.map(({ dealId }) => dealId));
  if (decisions && selected) {
    if (!selected.size || selected.size !== decisions.length || [...selected.keys()].some((id) => !cashflowIds.has(id) || counts.get(id) !== 1)) {
      throw new ApiError(400, "Deal yang dipilih tidak unik atau tidak ditemukan di laporan MT5.");
    }
    const ledgerIds = decisions.flatMap(({ ledgerId }) => ledgerId === null ? [] : [ledgerId]);
    if (new Set(ledgerIds).size !== ledgerIds.length) {
      throw new ApiError(400, "Satu catatan ledger hanya boleh ditautkan ke satu deal.");
    }
  }
  const report: ImportReport = {
    imported: 0, duplicates: 0, reconciled: 0, depositsImported: 0, withdrawalsImported: 0, cashflowDuplicates: 0,
    feesImported: 0, feeDuplicates: 0, cashflowsLinked: 0, pendingCashflows: [],
    skipped: selected ? 0 : errors.length, errors: selected ? [] : errors, registeredSymbols: [],
  };

  const legacyFeePositions: typeof positions = [];
  for (const row of selected ? [] : positions) {
    try {
      const result = await prisma.$transaction(async (tx) => {
        await lockTradeWrites(tx, userId);
        await requireActiveAccount(userId, accountId, tx);
        const existingTrade = await tx.trade.findUnique({
          where: { accountId_ticket: { accountId, ticket: row.ticket } },
          include: {
            instrument: { select: { symbol: true } },
            executions: { select: { id: true, kind: true, quantity: true, externalId: true } },
          },
        });
        const executionId = `import:${accountId}:${row.ticket}`;
        const close = {
          kind: "CLOSE" as const,
          quantity: row.lot,
          price: row.closePrice,
          executedAt: row.closeAt,
          commission: 0,
          swap: 0,
          fees: 0,
          externalId: executionId,
        };

        if (existingTrade) {
          if (existingTrade.status === "CLOSED") {
            return { kind: "duplicate" as const,
              hasLegacyFees: !existingTrade.fees.isZero() && existingTrade.executions.some((entry) => entry.externalId === executionId) };
          }
          const [entry] = existingTrade.executions;
          if (existingTrade.status !== "OPEN" || existingTrade.direction !== row.direction ||
              existingTrade.instrument.symbol !== row.symbol || !existingTrade.lot.eq(row.lot.toString()) ||
              !existingTrade.entryPrice.eq(row.openPrice.toString()) || existingTrade.entryAt.getTime() !== row.openAt.getTime() ||
              existingTrade.executions.length !== 1 || entry?.kind !== "ENTRY" || !entry.quantity.eq(row.lot.toString())) {
            return { kind: "conflict" as const };
          }
          await tx.tradeExecution.update({
            where: { id: entry.id },
            data: { commission: row.commission, swap: row.swap },
          });
          await recordTradeExecution(tx, userId, existingTrade.id, close, row.netPnl.minus(existingTrade.fees.toString()));
          return { kind: "reconciled" as const, hasLegacyFees: !existingTrade.fees.isZero() };
        }

        const pricePrecision = Math.max(2, row.openPrice.decimalPlaces(), row.closePrice.decimalPlaces(),
          row.stopLoss?.decimalPlaces() ?? 0, row.takeProfit?.decimalPlaces() ?? 0);
        const existingInstrument = await findInstrumentBySymbol(tx, userId, row.symbol);
        const instrument = existingInstrument ?? await tx.instrument.create({
          data: { ownerId: userId, symbol: row.symbol, name: row.symbol, category: "custom", pricePrecision },
        });
        await raiseInstrumentPricePrecision(tx, userId, instrument, pricePrecision);

        const trade = await createTradeEntry(tx, userId, instrument, {
          accountId,
          ticket: row.ticket,
          direction: row.direction,
          lot: row.lot,
          entryAt: row.openAt,
          entryPrice: row.openPrice,
          initialStopLoss: row.stopLoss,
          initialTakeProfit: row.takeProfit,
          commission: row.commission,
          swap: row.swap,
          fees: 0,
        });
        await recordTradeExecution(tx, userId, trade.id, close, row.netPnl);
        return { kind: "imported" as const, registeredSymbol: existingInstrument ? null : row.symbol };
      });

      switch (result.kind) {
        case "duplicate":
          report.duplicates++;
          if (result.hasLegacyFees) legacyFeePositions.push(row);
          break;
        case "reconciled":
          report.reconciled++;
          if (result.hasLegacyFees) legacyFeePositions.push(row);
          break;
        case "conflict":
          report.skipped++;
          report.errors.push(`Baris ${row.rowNumber} · Posisi ${row.ticket} berbeda dengan trade yang ada`);
          break;
        case "imported":
          report.imported++;
          if (result.registeredSymbol) report.registeredSymbols.push(result.registeredSymbol);
          break;
      }
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || !["P2000", "P2020"].includes(error.code)) throw error;
      report.skipped++;
      report.errors.push(`Baris ${row.rowNumber} · Nilai posisi di luar rentang yang didukung`);
    }
  }

  const rows = selected ? cashflows.filter(({ dealId }) => selected.has(dealId)) : [...cashflows, ...fees];
  for (const row of rows) {
    if (cashflowIds.has(row.dealId) && counts.get(row.dealId)! > 1) {
      report.skipped++;
      report.errors.push(`Baris ${row.rowNumber} · Deal ${row.dealId} muncul lebih dari sekali. Periksa laporan MT5.`);
      continue;
    }
    const result = await prisma.$transaction(async (tx) => {
      await lockTradeWrites(tx, userId);
      await requireActiveAccount(userId, accountId, tx);
      const ledgerId = selected?.get(row.dealId);
      const existing = await tx.accountTransaction.findUnique({
        where: { accountId_mt5DealId: { accountId, mt5DealId: row.dealId } },
        select: { id: true, mt5ReconciledAt: true },
      });
      if (existing) return ledgerId === undefined || (ledgerId === null ? !existing.mt5ReconciledAt : existing.id === ledgerId)
        ? "duplicate" : "already-resolved";
      if (row.type === "FEE" && legacyFeePositions.some((position) =>
        (!row.symbol || row.symbol === position.symbol) &&
        position.openAt <= row.occurredAt && row.occurredAt <= position.closeAt)) {
        return "ambiguous";
      }

      const createWithdrawal = () => tx.withdrawal.create({
        data: {
          userId, projectId: account.projectId, accountId, status: "COMPLETED",
          amountUSD: tradingAmountToUsd(row.amount.abs(), currency), completedAt: row.occurredAt, note: row.comment,
        },
        select: { id: true },
      });

      if (row.type !== "FEE") {
        // ponytail: match exact amounts only; support split or net-of-fee transfers once broker references are available.
        const candidates = await tx.accountTransaction.findMany({
          where: {
            userId, accountId, type: row.type, amount: row.amount, currency,
            reversalOfId: null, reversals: { none: {} },
            OR: [{ mt5DealId: null }, { mt5ReconciledAt: { not: null } }],
          },
          select: { id: true, occurredAt: true, note: true, mt5DealId: true, withdrawalId: true },
          orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
        });
        const candidate = ledgerId ? candidates.find((entry) => entry.id === ledgerId && !entry.mt5DealId) : undefined;
        if (candidate) {
          const mt5ReconciledAt = new Date();
          const withdrawalId = row.type === "WITHDRAWAL" && !candidate.withdrawalId ? (await createWithdrawal()).id : undefined;
          await tx.accountTransaction.update({ where: { id: candidate.id }, data: { mt5DealId: row.dealId, mt5ReconciledAt, withdrawalId } });
          await tx.auditLog.create({ data: {
            userId, action: "reconcile-mt5-cashflow", entity: "AccountTransaction", entityId: candidate.id,
            after: { accountId, mt5DealId: row.dealId, mt5ReconciledAt: mt5ReconciledAt.toISOString() },
          } });
          return "linked";
        }
        if (ledgerId || (ledgerId === undefined && candidates.length)) {
          const pending: PendingCashflow = {
            dealId: row.dealId, type: row.type, amount: row.amount.toString(), currency,
            occurredAt: row.occurredAt.toISOString(), comment: row.comment,
            ...(ledgerId ? { conflict: "Catatan tidak lagi dapat ditautkan. Periksa pilihan lagi." } : {}),
            candidates: candidates.map(({ id, occurredAt, note, mt5DealId }) => ({
              id, occurredAt: occurredAt.toISOString(), note, linked: mt5DealId !== null,
            })),
          };
          return { pending };
        }
      }

      const withdrawal = row.type === "WITHDRAWAL" ? await createWithdrawal() : null;
      await tx.accountTransaction.create({
        data: {
          userId, accountId, type: row.type, amount: row.amount, currency: account.currency,
          occurredAt: row.occurredAt, note: row.comment, mt5DealId: row.dealId, withdrawalId: withdrawal?.id,
        },
      });
      return "imported";
    });
    if (typeof result === "object") {
      report.pendingCashflows.push(result.pending);
    } else if (result === "already-resolved") {
      report.skipped++;
      report.errors.push(`Deal ${row.dealId} · Sudah dicatat dengan pilihan lain. Periksa buku besar.`);
    } else if (result === "linked") {
      report.cashflowsLinked++;
    } else if (result === "ambiguous") {
      report.skipped++;
      report.errors.push("Baris " + row.rowNumber + " · Fee deal belum diimpor karena mungkin sudah tercatat pada posisi lama.");
    } else if (row.type === "FEE") {
      if (result === "imported") report.feesImported++;
      else report.feeDuplicates++;
    } else if (result === "duplicate") report.cashflowDuplicates++;
    else if (row.type === "DEPOSIT") report.depositsImported++;
    else report.withdrawalsImported++;
  }

  report.registeredSymbols.sort();
  await audit({ userId, action: "import", entity: "TradingAccount", entityId: accountId,
    after: { ...report, pendingCashflows: report.pendingCashflows.length }, req });
  return report;
}
