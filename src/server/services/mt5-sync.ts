import { prisma } from "@/server/db";
import { importStatement } from "./imports";
import type { CashflowDecision } from "@/server/mt5-report";

/**
 * MT5 read-only sync (v1.1.0).
 * - Never sends orders — import direction only (PRD guardrail).
 * - Positions and cash movements use their broker IDs to prevent duplicate entries.
 * - Stale-data warning when the last successful sync is older than the threshold.
 */

export const SYNC_STALE_AFTER_HOURS = 72;

export interface SyncStatus {
  lastSyncAt: Date | null;
  lastSyncResult: string | null;
  stale: boolean;
  staleHours: number | null;
}

export async function mt5SyncStatus(userId: string): Promise<SyncStatus> {
  const last = await prisma.auditLog.findFirst({
    where: { userId, action: { in: ["mt5-sync", "mt5-sync-pending"] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (!last) return { lastSyncAt: null, lastSyncResult: null, stale: true, staleHours: null };
  const hours = (Date.now() - last.createdAt.getTime()) / 3_600_000;
  const details = last.after as { summary?: string; pendingDeals?: { dealId: string; type: "DEPOSIT" | "WITHDRAWAL" | "FEE"; amount: string; currency: string; symbol?: string; occurredAt?: string }[] } | null;
  let pending = last.action === "mt5-sync-pending";
  let summary = details?.summary ?? null;
  if (pending && last.entityId && details?.pendingDeals?.length) {
    const feeIds = details.pendingDeals.filter(({ type }) => type === "FEE").map(({ dealId }) => `mt5-included:${last.entityId}:${dealId}`);
    const [posted, included] = await prisma.$transaction([
      prisma.accountTransaction.findMany({
        where: { userId, accountId: last.entityId, mt5DealId: { in: details.pendingDeals.map(({ dealId }) => dealId) } },
        select: { mt5DealId: true, type: true, amount: true, currency: true, occurredAt: true, note: true },
      }),
      prisma.auditLog.findMany({
        where: { id: { in: feeIds }, userId, entityId: last.entityId, action: "mt5-fee-included" }, select: { after: true },
      }),
    ], { isolationLevel: "RepeatableRead" });
    const byDeal = new Map(posted.map((row) => [row.mt5DealId, row]));
    const includedFees = new Map(included.map(({ after }) => {
      const fee = after as { dealId: string; amount: string; currency: string; symbol?: string; occurredAt?: string };
      return [fee.dealId, fee];
    }));
    const remaining = details.pendingDeals.filter(({ dealId, type, amount, currency, symbol, occurredAt }) => {
      const row = byDeal.get(dealId);
      if (row) return row.type !== type || !row.amount.eq(amount) || row.currency !== currency || (type === "FEE" &&
        (Boolean(occurredAt && row.occurredAt.toISOString() !== occurredAt) ||
          Boolean(symbol !== undefined && row.note?.startsWith(`Fee deal ${dealId} · `) && row.note !== `Fee deal ${dealId} · ${symbol || "—"}`)));
      const fee = includedFees.get(dealId);
      return type !== "FEE" || !fee || fee.amount !== amount || fee.currency !== currency ||
        (symbol !== undefined && fee.symbol !== symbol) || (occurredAt !== undefined && fee.occurredAt !== occurredAt);
    }).length;
    pending = remaining > 0;
    summary = summary?.replace(/\d+ perlu konfirmasi pada permintaan ini/, `${remaining} masih perlu konfirmasi pada unggahan terakhir`) ?? null;
  }
  return {
    lastSyncAt: last.createdAt,
    lastSyncResult: summary,
    stale: pending || hours > SYNC_STALE_AFTER_HOURS,
    staleHours: Math.round(hours),
  };
}

export async function mt5Sync(
  userId: string,
  accountId: string,
  bytes: Buffer,
  req?: Request,
  decisions?: CashflowDecision[],
  signal = req?.signal,
) {
  const report = await importStatement(userId, accountId, bytes, req, decisions, signal);
  const newEntries = report.imported + report.reconciled + report.depositsImported + report.withdrawalsImported + report.feesImported;
  const summary = `${report.imported} posisi baru, ${report.reconciled} posisi terbuka ditutup, ${report.duplicates} duplikat posisi. ${report.depositsImported} setoran, ${report.withdrawalsImported} penarikan, ${report.cashflowDuplicates} duplikat arus kas. ${report.cashflowsLinked} arus kas ditautkan, ${report.pendingCashflows.length} perlu konfirmasi pada permintaan ini. ${report.feesImported} biaya baru, ${report.feeDuplicates} duplikat biaya, ${report.includedFees.length} sudah termasuk. ${report.skipped} baris bermasalah.`;
  if (report.interrupted || newEntries + report.duplicates + report.cashflowDuplicates + report.feeDuplicates + report.includedFees.length + report.cashflowsLinked + report.pendingCashflows.length === 0) return { ...report, summary };
  const { pendingCashflows, includedFees, ...counts } = report;
  await prisma.auditLog.create({
    data: {
      userId,
      action: decisions ? "mt5-confirm-cashflows" : pendingCashflows.length ? "mt5-sync-pending" : "mt5-sync",
      entity: "TradingAccount",
      entityId: accountId,
      after: { summary, ...counts, includedFees: includedFees.length, pendingCashflows: pendingCashflows.length, pendingDeals: pendingCashflows.map(({ dealId, type, amount, currency, symbol, occurredAt }) =>
        ({ dealId, type, amount, currency, ...(type === "FEE" ? { symbol: symbol ?? "", occurredAt } : {}) })) },
    },
  });
  if (newEntries > 0) {
    await prisma.notification.create({
      data: {
        userId,
        kind: "journal",
        title: "Sinkronisasi riwayat MT5 selesai",
        body: summary,
        severity: "INFO",
        link: report.imported + report.reconciled > 0 ? "/journal" : "/transactions",
      },
    });
  }
  return { ...report, summary };
}
