import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { configuredAuthSecret } from "@/lib/session";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { audit } from "@/server/audit";
import { tradingAmountToUsd } from "@/lib/money";
import { checkMt5Cancellation, MAX_CASHFLOW_COMMENT_CHARS, parseMt5Report, type CashflowDecision } from "@/server/mt5-report";
import { requireActiveAccount } from "./accounts";
import { createTradeEntry, findInstrumentBySymbol, lockTradeWrites, raiseInstrumentPricePrecision, recordTradeExecution } from "./trades";

export interface PendingCashflow {
  dealId: string;
  type: "DEPOSIT" | "WITHDRAWAL" | "FEE";
  amount: string;
  currency: string;
  occurredAt: string;
  comment: string;
  conflict?: string;
  feeToken?: string;
  symbol?: string;
  candidates: { id: string; occurredAt: string; note: string | null; linked: boolean }[];
  moreCandidates: boolean;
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
  includedFees: PendingCashflow[];
  feesImported: number;
  feeDuplicates: number;
  skipped: number;
  interrupted: boolean;
  errors: string[];
  registeredSymbols: string[];
}

function cashflowReference(comment: string) {
  return comment.replace(/^(?:dp|deposit|wd|withdrawal)\b/i, "").trim().replace(/\s+/g, " ");
}

export async function importStatement(
  userId: string,
  accountId: string,
  bytes: Buffer,
  req?: Request,
  decisions?: CashflowDecision[],
  signal = req?.signal,
): Promise<ImportReport> {
  checkMt5Cancellation(signal);
  const account = await requireActiveAccount(userId, accountId);
  const { currency, positions, cashflows, fees, errors } = await parseMt5Report(bytes, signal);
  checkMt5Cancellation(signal);
  if (currency !== account.currency) {
    throw new ApiError(400, `Mata uang laporan MT5 (${currency}) berbeda dengan akun tujuan (${account.currency}).`);
  }
  const selected = decisions && new Map(decisions.map((decision) => [decision.dealId, decision]));
  let uploadHash: string | undefined;
  const feeToken = (dealId: string, version: string | null = null) => {
    const secret = configuredAuthSecret();
    if (!secret) throw new ApiError(500, "Konfirmasi biaya MT5 belum dikonfigurasi.");
    uploadHash ??= createHash("sha256").update(bytes).digest("hex");
    return createHmac("sha256", secret).update(JSON.stringify(["mt5-fee", userId, accountId, uploadHash, dealId, version])).digest("hex");
  };
  const uniqueCashflows = new Map<string, (typeof cashflows)[number]>();
  const conflictingDeals = new Set<string>();
  const uniqueFees = new Map<string, (typeof fees)[number]>();
  const repeatedFees = new Map<string, number>();
  for (const fee of fees) {
    const prior = uniqueFees.get(fee.dealId);
    if (!prior) uniqueFees.set(fee.dealId, fee);
    else if (prior.symbol === fee.symbol && prior.amount.eq(fee.amount) && prior.occurredAt.getTime() === fee.occurredAt.getTime()) {
      repeatedFees.set(fee.dealId, (repeatedFees.get(fee.dealId) ?? 0) + 1);
    } else conflictingDeals.add(fee.dealId);
  }
  const repeatedCashflows = new Map<string, number>();
  for (const row of cashflows) {
    if (uniqueFees.has(row.dealId)) conflictingDeals.add(row.dealId);
    const prior = uniqueCashflows.get(row.dealId);
    if (!prior) uniqueCashflows.set(row.dealId, row);
    else if (prior.type === row.type && prior.amount.eq(row.amount) && cashflowReference(prior.comment) === cashflowReference(row.comment) && prior.occurredAt.getTime() === row.occurredAt.getTime()) {
      repeatedCashflows.set(row.dealId, (repeatedCashflows.get(row.dealId) ?? 0) + 1);
    } else conflictingDeals.add(row.dealId);
  }
  const matchesFeeToken = (token: string, dealId: string, version: string | null = null) =>
    timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(feeToken(dealId, version), "hex"));
  if (decisions && selected) {
    if (!selected.size || selected.size !== decisions.length || decisions.some(({ dealId, ledgerId, included, feeToken: token }) =>
      conflictingDeals.has(dealId) || (uniqueFees.has(dealId)
        ? ledgerId !== null || !token || !/^[a-f0-9]{64}$/.test(token)
        : !uniqueCashflows.has(dealId) || Boolean(included || token)))) {
      throw new ApiError(400, "Pilihan tidak cocok dengan laporan MT5. Unggah ulang laporan untuk meninjau deal.");
    }
    const feesToVerify = decisions.filter(({ dealId, feeToken: token }) => uniqueFees.has(dealId) && !matchesFeeToken(token!, dealId));
    if (feesToVerify.length) {
      const markers = await prisma.auditLog.findMany({
        where: { userId, id: { in: feesToVerify.map(({ dealId }) => `mt5-included:${accountId}:${dealId}`) } },
        select: { id: true, after: true },
      });
      const versions = new Map(markers.map(({ id, after }) => [id, (after as { version?: string } | null)?.version ?? "legacy"]));
      for (const { dealId, feeToken: token } of feesToVerify) {
        const version = versions.get(`mt5-included:${accountId}:${dealId}`);
        if (!matchesFeeToken(token!, dealId) && (!version || !matchesFeeToken(token!, dealId, version))) {
          throw new ApiError(400, "Pilihan tidak cocok dengan laporan MT5. Unggah ulang laporan untuk meninjau deal.");
        }
      }
    }
    const ledgerIds = decisions.flatMap(({ ledgerId }) => ledgerId === null ? [] : [ledgerId]);
    if (new Set(ledgerIds).size !== ledgerIds.length) {
      throw new ApiError(400, "Satu catatan ledger hanya boleh ditautkan ke satu deal.");
    }
  }
  const report: ImportReport = {
    imported: 0, duplicates: 0, reconciled: 0, depositsImported: 0, withdrawalsImported: 0, cashflowDuplicates: 0,
    feesImported: 0, feeDuplicates: 0, cashflowsLinked: 0, pendingCashflows: [], includedFees: [],
    skipped: selected ? 0 : errors.length, interrupted: false, errors: selected ? [] : errors, registeredSymbols: [],
  };

  let failed = false;
  try {
    return await postRows();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await audit({ userId, action: "import", entity: "TradingAccount", entityId: accountId,
      after: { ...report, failed, pendingCashflows: report.pendingCashflows.length, includedFees: report.includedFees.length }, req });
  }

  async function postRows(): Promise<ImportReport> {
  const closedTickets = new Set<string>();
  if (!selected && positions.length) {
    const closed = await prisma.trade.findMany({
      where: { userId, accountId, status: "CLOSED", ticket: { in: positions.map(({ ticket }) => ticket) } },
      select: { ticket: true },
    });
    for (const trade of closed) if (trade.ticket) closedTickets.add(trade.ticket);
  }
  for (const row of selected ? [] : positions) {
    if (signal?.aborted) { report.interrupted = true; break; }
    if (closedTickets.has(row.ticket)) {
      report.duplicates++;
      continue;
    }
    try {
      const result = await prisma.$transaction(async (tx) => {
        await lockTradeWrites(tx, userId);
        await requireActiveAccount(userId, accountId, tx);
        if (signal?.aborted) return { kind: "interrupted" as const };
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
            return { kind: "duplicate" as const };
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
          return { kind: "reconciled" as const };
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

      if (result.kind === "interrupted") { report.interrupted = true; break; }
      switch (result.kind) {
        case "duplicate":
          report.duplicates++;
          break;
        case "reconciled":
          report.reconciled++;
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

  const rows = [...uniqueCashflows.values(), ...uniqueFees.values()].filter(({ dealId }) => !selected || selected.has(dealId));
  const postedDeals = new Map((selected || !rows.length || report.interrupted ? [] : await prisma.accountTransaction.findMany({
    // Reconciled IDs can be unlinked; check those again under the write lock.
    where: { userId, accountId, mt5ReconciledAt: null, mt5DealId: { in: rows.map(({ dealId }) => dealId) } },
    select: { mt5DealId: true, type: true, amount: true, currency: true, occurredAt: true, note: true },
  })).map((row) => [row.mt5DealId, row]));
  // ponytail: old fee rows have no symbol; compare it only when the importer recorded it.
  const feeDiffers = (posted: { occurredAt: Date; note: string | null }, row: (typeof rows)[number]) =>
    row.type === "FEE" && (posted.occurredAt.getTime() !== row.occurredAt.getTime() ||
      (posted.note?.startsWith(`${row.comment} · `) && posted.note !== `${row.comment} · ${row.symbol || "—"}`));
  for (const row of rows) {
    if (report.interrupted || signal?.aborted) { report.interrupted = true; break; }
    if (conflictingDeals.has(row.dealId)) {
      report.skipped++;
      report.errors.push(`Baris ${row.rowNumber} · Deal ${row.dealId} memiliki data berbeda. Periksa laporan MT5.`);
      continue;
    }
    const posted = postedDeals.get(row.dealId);
    if (posted && posted.type === row.type && posted.amount.eq(row.amount) && posted.currency === currency && !feeDiffers(posted, row)) {
      if (row.type === "FEE") report.feeDuplicates += 1 + (repeatedFees.get(row.dealId) ?? 0);
      else report.cashflowDuplicates += 1 + (repeatedCashflows.get(row.dealId) ?? 0);
      continue;
    }
    const result = await prisma.$transaction(async (tx) => {
      await lockTradeWrites(tx, userId);
      await requireActiveAccount(userId, accountId, tx);
      if (signal?.aborted) return "interrupted";
      const decision = selected?.get(row.dealId);
      const ledgerId = decision?.ledgerId;
      const existing = await tx.accountTransaction.findUnique({
        where: { accountId_mt5DealId: { accountId, mt5DealId: row.dealId } },
        select: { id: true, mt5ReconciledAt: true, type: true, amount: true, currency: true, occurredAt: true, note: true },
      });
      if (existing && (existing.type !== row.type || !existing.amount.eq(row.amount) || existing.currency !== currency || feeDiffers(existing, row))) return "conflict";
      if (existing) return !decision?.included && (ledgerId === undefined || (ledgerId === null ? !existing.mt5ReconciledAt : existing.id === ledgerId))
        ? "duplicate" : "already-resolved";
      const feeForReview = (version: string | null = null): PendingCashflow => ({
        dealId: row.dealId, type: "FEE", amount: row.amount.toString(), currency,
        occurredAt: row.occurredAt.toISOString(), comment: row.comment, feeToken: feeToken(row.dealId, version),
        symbol: row.type === "FEE" ? row.symbol : undefined,
        candidates: [], moreCandidates: false,
      });
      const markerId = `mt5-included:${accountId}:${row.dealId}`;
      const marker = await tx.auditLog.findUnique({ where: { id: markerId, userId, action: "mt5-fee-included" }, select: { after: true } });
      if (marker) {
        if (row.type !== "FEE") return "conflict";
        const stored = marker.after as { amount?: string; currency?: string; symbol?: string; occurredAt?: string; version?: string } | null;
        const version = stored?.version ?? "legacy";
        const same = stored?.amount === row.amount.toString() && stored.currency === currency &&
          stored.symbol === row.symbol && stored.occurredAt === row.occurredAt.toISOString();
        if (!decision) return same ? { includedFee: feeForReview(version) } : { pending: {
          ...feeForReview(version), conflict: "Rincian biaya berbeda dari penandaan sebelumnya. Tinjau laporan broker sebelum mengonfirmasi ulang.",
        } };
        if (same && decision.included) return { includedFee: feeForReview(version) };
        if (!matchesFeeToken(decision.feeToken!, row.dealId, version)) return "already-resolved";
        if (!decision.included) {
          const posting = await tx.accountTransaction.create({ data: {
            userId, accountId, type: "FEE", amount: row.amount, currency, occurredAt: row.occurredAt,
            note: `${row.comment} · ${row.symbol || "—"}`, mt5DealId: row.dealId,
          }, select: { id: true } });
          await tx.auditLog.update({ where: { id: markerId, userId }, data: { action: "mt5-fee-included-corrected" } });
          await tx.auditLog.create({ data: {
            userId, entity: "AccountTransaction", entityId: posting.id, action: "mt5-fee-correction-posted",
            before: stored ?? {}, after: { markerId, dealId: row.dealId },
          } });
          return "imported";
        }
      }
      if (row.type === "FEE" && decision?.included) {
        const after = { dealId: row.dealId, amount: row.amount.toString(), currency, symbol: row.symbol,
          occurredAt: row.occurredAt.toISOString(), version: randomUUID() };
        if (marker) {
          await tx.auditLog.update({ where: { id: markerId, userId }, data: { after } });
          await tx.auditLog.create({ data: { userId, entity: "TradingAccount", entityId: accountId,
            action: "mt5-fee-inclusion-correction", before: marker.after as object ?? {}, after: { markerId, ...after } } });
        } else await tx.auditLog.create({ data: { id: markerId, userId, entity: "TradingAccount", entityId: accountId,
          action: "mt5-fee-included", after } });
        return { includedFee: feeForReview(after.version) };
      }
      if (row.type === "FEE" && ledgerId !== null && await tx.trade.findFirst({
        where: { userId, accountId, status: "CLOSED", fees: { not: 0 }, entryAt: { lte: row.occurredAt }, exitAt: { gte: row.occurredAt },
          ...(row.symbol ? { instrument: { symbol: { in: [row.symbol, row.symbol.replace(/[^A-Z0-9]/g, "")] } } } : {}),
          executions: { some: { kind: "CLOSE", externalId: { startsWith: `import:${accountId}:` } } } },
        select: { id: true },
      })) {
        const pending: PendingCashflow = {
          ...feeForReview(), conflict: "Fee mungkin sudah tercatat pada posisi lama. Impor hanya jika broker mengonfirmasi biaya terpisah.",
        };
        return { pending };
      }

      const createWithdrawal = () => tx.withdrawal.create({
        data: {
          userId, projectId: account.projectId, accountId, status: "COMPLETED",
          amountUSD: tradingAmountToUsd(row.amount.abs(), currency), completedAt: row.occurredAt, note: row.comment.slice(0, MAX_CASHFLOW_COMMENT_CHARS),
        },
        select: { id: true },
      });

      if (row.type !== "FEE") {
        // ponytail: match exact amounts only; support split or net-of-fee transfers once broker references are available.
        const match = { userId, accountId, type: row.type, amount: row.amount, currency,
          reversalOfId: null, reversals: { none: {} } };
        const candidate = ledgerId ? await tx.accountTransaction.findFirst({
          where: { ...match, id: ledgerId, mt5DealId: null },
          select: { id: true, withdrawalId: true },
        }) : null;
        if (candidate) {
          const previousLinks = await tx.auditLog.findMany({
            where: { userId, entity: "AccountTransaction", entityId: candidate.id, action: "unlink-mt5-cashflow" },
            select: { before: true },
          });
          const mt5ReconciledAt = new Date(previousLinks.reduce((next, audit) => {
            const previous = Date.parse((audit.before as { mt5ReconciledAt?: string } | null)?.mt5ReconciledAt ?? "");
            return Number.isFinite(previous) ? Math.max(next, previous + 1) : next;
          }, Date.now()));
          const withdrawalId = row.type === "WITHDRAWAL" && !candidate.withdrawalId ? (await createWithdrawal()).id : undefined;
          if (row.type === "WITHDRAWAL" && candidate.withdrawalId) {
            await tx.withdrawal.updateMany({
              where: { id: candidate.withdrawalId, userId, status: "COMPLETED", receivedAmount: null },
              data: { completedAt: row.occurredAt },
            });
          }
          await tx.accountTransaction.update({ where: { id: candidate.id }, data: { mt5DealId: row.dealId, mt5ReconciledAt, withdrawalId } });
          await tx.auditLog.create({ data: {
            userId, action: "reconcile-mt5-cashflow", entity: "AccountTransaction", entityId: candidate.id,
            after: { accountId, mt5DealId: row.dealId, mt5ReconciledAt: mt5ReconciledAt.toISOString() },
          } });
          return "linked";
        }
        const maxCandidates = 12;
        const candidates = ledgerId === null ? [] : await tx.accountTransaction.findMany({
          where: { ...match, OR: [{ mt5DealId: null }, { mt5ReconciledAt: { not: null } }] },
          select: { id: true, occurredAt: true, note: true, mt5DealId: true },
          orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
          take: maxCandidates + 1,
        });
        if (ledgerId || (ledgerId === undefined && candidates.length)) {
          const pending: PendingCashflow = {
            dealId: row.dealId, type: row.type, amount: row.amount.toString(), currency,
            occurredAt: row.occurredAt.toISOString(), comment: row.comment.slice(0, MAX_CASHFLOW_COMMENT_CHARS),
            ...(ledgerId ? { conflict: "Catatan tidak lagi dapat ditautkan. Periksa pilihan lagi." } : {}),
            moreCandidates: candidates.length > maxCandidates,
            candidates: candidates.slice(0, maxCandidates).map(({ id, occurredAt, note, mt5DealId }) => ({
              id, occurredAt: occurredAt.toISOString(), note: note?.slice(0, 300) ?? null, linked: mt5DealId !== null,
            })),
          };
          return { pending };
        }
      }

      const withdrawal = row.type === "WITHDRAWAL" ? await createWithdrawal() : null;
      await tx.accountTransaction.create({
        data: {
          userId, accountId, type: row.type, amount: row.amount, currency: account.currency,
          occurredAt: row.occurredAt, note: row.type === "FEE" ? `${row.comment} · ${row.symbol || "—"}` : row.comment.slice(0, MAX_CASHFLOW_COMMENT_CHARS),
          mt5DealId: row.dealId, withdrawalId: withdrawal?.id,
        },
      });
      return "imported";
    });
    if (result === "interrupted") { report.interrupted = true; break; }
    if (!selected && row.type !== "FEE" && (result === "duplicate" || result === "imported")) {
      report.cashflowDuplicates += repeatedCashflows.get(row.dealId) ?? 0;
    }
    if (typeof result === "object") {
      if (result.includedFee) {
        report.includedFees.push(result.includedFee);
        if (!selected) report.feeDuplicates += repeatedFees.get(row.dealId) ?? 0;
      } else report.pendingCashflows.push(result.pending);
    } else if (result === "conflict") {
      report.skipped++;
      report.errors.push(`Deal ${row.dealId} · Rincian deal (jenis, nominal, mata uang, waktu, atau simbol) berbeda dari catatan yang sudah ada.`);
    } else if (result === "already-resolved") {
      report.skipped++;
      report.errors.push(`Deal ${row.dealId} · Sudah dicatat dengan pilihan lain. Periksa buku besar.`);
    } else if (result === "linked") {
      report.cashflowsLinked++;
    } else if (row.type === "FEE") {
      if (result === "imported") report.feesImported++;
      else report.feeDuplicates++;
      if (!selected) report.feeDuplicates += repeatedFees.get(row.dealId) ?? 0;
    } else if (result === "duplicate") report.cashflowDuplicates++;
    else if (row.type === "DEPOSIT") report.depositsImported++;
    else report.withdrawalsImported++;
  }

  report.registeredSymbols.sort();
  return report;
  }
}
