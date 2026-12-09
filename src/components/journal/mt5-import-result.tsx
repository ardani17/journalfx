"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import { Input, Select } from "@/components/ui/field";
import { fmtDateTimeID } from "@/lib/dates";
import { fmtTradingMoney } from "@/lib/money";
import type { ImportReport } from "@/server/services/imports";

const decisionField = (dealId: string) => `mt5-cashflow-${dealId}`;

export function useMt5Import(endpoint: string, failure: string) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ accountId: string; report: ImportReport } | null>(null);
  const report = upload?.report ?? null;
  const [loading, setLoading] = useState(false);
  const [correcting, setCorrecting] = useState(false);

  function updateCorrection(event: FormEvent<HTMLFormElement>) {
    setCorrecting(Array.from(event.currentTarget.querySelectorAll<HTMLSelectElement>("select[data-fee-correction]"))
      .some((field) => field.value === "new"));
  }

  function reset() {
    setError(null);
    setUpload(null);
    setCorrecting(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    setError(null);
    const form = event.currentTarget;
    const data = new FormData(form);
    const accountId = data.get("accountId");
    if (typeof accountId !== "string" || !accountId) {
      setError("Pilih akun tujuan.");
      return;
    }
    if (upload && upload.accountId !== accountId) {
      reset();
      setError("Akun tujuan berubah. Unggah ulang laporan untuk akun yang dipilih.");
      return;
    }
    const file = data.get("file");
    if (!(file instanceof File) || file.size === 0) {
      setError("Pilih berkas riwayat transaksi MT5 (.xlsx).");
      return;
    }
    const decisions = report && [...report.pendingCashflows, ...report.includedFees].flatMap(({ dealId, feeToken }) => {
      const value = data.get(decisionField(dealId));
      data.delete(decisionField(dealId));
      const manualField = `${decisionField(dealId)}-older`;
      const manual = data.get(manualField);
      data.delete(manualField);
      const choice = value === "older" ? manual : value;
      return typeof choice === "string" && choice ? [{ dealId, ledgerId: value === "new" || value === "included" ? null : choice,
        ...(feeToken ? { feeToken } : {}), ...(value === "included" ? { included: true } : {}) }] : [];
    });
    if (report?.pendingCashflows.length && !decisions?.length) {
      setError("Pilih tindakan untuk setidaknya satu deal.");
      return;
    }
    if (decisions?.length) {
      if (decisions.length > 250) {
        setError("Konfirmasi maksimal 250 deal per permintaan.");
        return;
      }
      data.set("cashflowDecisions", JSON.stringify(decisions));
    }
    setLoading(true);
    try {
      const response = await fetch(endpoint, { method: "POST", body: data });
      const body = await response.json();
      if (!response.ok || !body.ok) {
        setError(body.error ?? failure);
        return;
      }
      const result: ImportReport = body.data;
      if (result.interrupted) {
        setUpload(null);
        setError(`Impor terhenti. ${result.imported + result.reconciled} posisi dan ${result.depositsImported + result.withdrawalsImported + result.feesImported + result.cashflowsLinked} transaksi ledger telah dicatat atau ditautkan. Ekspor rentang lebih pendek untuk mengimpor baris yang tersisa ke akun yang sama.`);
        router.refresh();
        return;
      }
      if (report && decisions?.length) {
        const submitted = new Set(decisions.map(({ dealId }) => dealId));
        const unresolved = new Set(result.pendingCashflows.map(({ dealId }) => dealId));
        const claimed = new Set(decisions.flatMap(({ dealId, ledgerId }) =>
          ledgerId && !unresolved.has(dealId) && !result.errors.some((error) => error.startsWith(`Deal ${dealId} ·`)) ? [ledgerId] : []));
        setCorrecting(false);
        for (const { dealId } of decisions) {
          const field = form.elements.namedItem(decisionField(dealId));
          if (field instanceof HTMLSelectElement) field.value = "";
          const manual = form.elements.namedItem(`${decisionField(dealId)}-older`);
          if (manual instanceof HTMLInputElement) { manual.value = ""; manual.disabled = true; }
        }
        const deferred = report.pendingCashflows.filter(({ dealId }) => !submitted.has(dealId)).map((deal) => ({
          ...deal,
          candidates: deal.candidates.map((candidate) => claimed.has(candidate.id) ? { ...candidate, linked: true } : candidate),
        }));
        setUpload({ accountId, report: {
          ...report,
          depositsImported: report.depositsImported + result.depositsImported,
          withdrawalsImported: report.withdrawalsImported + result.withdrawalsImported,
          cashflowDuplicates: report.cashflowDuplicates + result.cashflowDuplicates,
          cashflowsLinked: report.cashflowsLinked + result.cashflowsLinked,
          feesImported: report.feesImported + result.feesImported,
          feeDuplicates: report.feeDuplicates + result.feeDuplicates,
          pendingCashflows: [...deferred, ...result.pendingCashflows],
          includedFees: [...report.includedFees.filter(({ dealId }) => !submitted.has(dealId)), ...result.includedFees],
          skipped: report.skipped + result.skipped,
          errors: [...new Set([...report.errors, ...result.errors])],
        } });
      } else setUpload({ accountId, report: result });
      router.refresh();
    } catch {
      setError("Tidak dapat menghubungi server.");
    } finally {
      setLoading(false);
    }
  }

  return { error, report, loading, reset, submit, updateCorrection, confirming: correcting || Boolean(report?.pendingCashflows.length) };
}

export function Mt5ImportResult({ report, loading }: { report: ImportReport; loading: boolean }) {
  const id = useId();
  const date = (value: string) => `${fmtDateTimeID(value, "UTC")} UTC`;
  return (
    <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-primary">
      <div role="status" className="space-y-1">
        <p>{report.imported} posisi baru, {report.reconciled} posisi terbuka ditutup, {report.duplicates} duplikat posisi dilewati.</p>
        <p>{report.depositsImported} setoran, {report.withdrawalsImported} penarikan, {report.cashflowDuplicates} duplikat arus kas dilewati.</p>
        <p>{report.cashflowsLinked} arus kas ditautkan, {report.pendingCashflows.length} menunggu konfirmasi.</p>
        <p>{report.feesImported} biaya dicatat di buku besar, {report.feeDuplicates} duplikat biaya dilewati, {report.includedFees.length} sudah termasuk.</p>
        <p>{report.skipped} baris bermasalah.</p>
      </div>
      {report.pendingCashflows.length > 0 && (
        <fieldset disabled={loading} className="space-y-2 text-ink">
          <legend className="font-semibold">Periksa kemungkinan transaksi ganda</legend>
          <p>Nominal yang sama belum tentu transaksi yang sama. Cocokkan dengan riwayat broker sebelum menautkan.</p>
          <ul className="max-h-72 space-y-2 overflow-auto">
            {report.pendingCashflows.map((deal) => (
              <li key={deal.dealId} className="space-y-1 rounded border border-line p-2">
                <label htmlFor={`${id}-${deal.dealId}`} className="block font-medium">
                  {deal.type === "DEPOSIT" ? "Setoran" : deal.type === "WITHDRAWAL" ? "Penarikan" : "Biaya broker"} · {fmtTradingMoney(deal.amount, deal.currency)} · Deal {deal.dealId}{deal.symbol ? ` · ${deal.symbol}` : ""}
                </label>
                <p className="break-words text-muted">Waktu laporan (diasumsikan UTC): {date(deal.occurredAt)}{deal.comment ? ` · ${deal.comment}` : ""}</p>
                {deal.conflict && <p role="alert" className="text-loss">{deal.conflict}</p>}
                {deal.moreCandidates && <p className="text-muted">Hanya 12 catatan terbaru ditampilkan. Untuk catatan lama, salin ID dari Transaksi Ledger.</p>}
                <Select id={`${id}-${deal.dealId}`} name={decisionField(deal.dealId)} defaultValue="" onChange={(event) => {
                  const field = event.currentTarget.form?.elements.namedItem(`${decisionField(deal.dealId)}-older`);
                  if (field instanceof HTMLInputElement) field.disabled = event.currentTarget.value !== "older";
                }}>
                  <option value="">Nanti — jangan catat deal ini</option>
                  {deal.candidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id} disabled={candidate.linked}>
                      {candidate.linked ? "Sudah ditautkan" : "Tautkan ke catatan"} · {date(candidate.occurredAt)} · #{candidate.id.slice(-6)}{candidate.note ? ` · ${candidate.note}` : ""}
                    </option>
                  ))}
                  {deal.moreCandidates && <option value="older">Tautkan memakai ID catatan lama</option>}
                  {deal.feeToken && <option value="included">Sudah termasuk dalam posisi lama — jangan tambah biaya</option>}
                  <option value="new">Impor sebagai transaksi baru</option>
                </Select>
                {deal.moreCandidates && <Input name={`${decisionField(deal.dealId)}-older`} aria-label={`ID ledger lama untuk deal ${deal.dealId}`} placeholder="ID catatan ledger lama" maxLength={64} pattern="[a-zA-Z0-9]{1,64}" required disabled />}
              </li>
            ))}
          </ul>
        </fieldset>
      )}
      {report.includedFees.length > 0 && <details>
        <summary>Biaya ditandai sudah tercatat ({report.includedFees.length})</summary>
        <ul className="max-h-72 space-y-2 overflow-auto">
          {report.includedFees.map((fee) => <li key={fee.dealId}>
            <label htmlFor={`${id}-${fee.dealId}`}>Deal {fee.dealId}{fee.symbol ? ` · ${fee.symbol}` : ""} · {fmtTradingMoney(fee.amount, fee.currency)} · {date(fee.occurredAt)}</label>
            <Select id={`${id}-${fee.dealId}`} name={decisionField(fee.dealId)} defaultValue="" disabled={loading} data-fee-correction>
              <option value="">Tetap sudah tercatat</option>
              <option value="new">Koreksi: impor sebagai biaya baru</option>
            </Select>
          </li>)}
        </ul>
      </details>}
      {report.registeredSymbols.length > 0 && <p>Simbol baru · {report.registeredSymbols.join(", ")}</p>}
      {report.errors.length > 0 && (
        <details>
          <summary className="cursor-pointer">Lihat baris bermasalah</summary>
          <ul className="mt-1 max-h-40 space-y-1 overflow-auto text-muted">
            {report.errors.map((error, i) => <li key={i}>{error}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}
