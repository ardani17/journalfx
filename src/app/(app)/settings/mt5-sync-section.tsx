"use client";

import { RefreshCw, Upload } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Select } from "@/components/ui/field";
import { fmtDateID } from "@/lib/dates";
import { Mt5ImportResult, useMt5Import } from "@/components/journal/mt5-import-result";

export function Mt5SyncSection({
  accounts,
  status,
}: {
  accounts: { id: string; name: string; currency: string }[];
  status: { lastSyncAt: string | null; lastSyncResult: string | null; stale: boolean; staleHours: number | null };
}) {
  const { error, report, loading, reset, submit, updateCorrection, confirming } = useMt5Import("/api/integrations/mt5/sync", "Sinkronisasi gagal.");

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RefreshCw className="h-4 w-4 text-primary" aria-hidden /> Sinkronisasi MT5 (hanya baca)
          {status.stale ? (
            <Badge tone="warn">{status.lastSyncAt ? `Data ${status.staleHours} jam lalu` : "Belum disinkronkan"}</Badge>
          ) : (
            <Badge tone="success">Unggahan terakhir selesai</Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs leading-relaxed text-muted">
          Unggah laporan riwayat transaksi MT5 (.xlsx) untuk mencatat posisi, setoran, dan penarikan. Entri yang sudah diimpor ke akun tujuan akan dilewati.
        </p>
        {status.lastSyncAt ? (
          <p className="tnum text-[11px] text-faint">
            Sinkronisasi terakhir {fmtDateID(status.lastSyncAt, "d MMM yyyy, HH:mm")}
            {status.lastSyncResult ? ` — ${status.lastSyncResult}` : ""}
          </p>
        ) : null}
        <form onSubmit={submit} onChange={updateCorrection} className="flex flex-wrap items-end gap-3">
          <Field label="Akun" htmlFor="m5-account" className="min-w-40">
            <Select id="m5-account" name="accountId" defaultValue={accounts[0]?.id ?? ""} required onChange={reset} disabled={loading}>
              {accounts.length === 0 && <option value="">Belum ada akun trading aktif</option>}
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>
              ))}
            </Select>
          </Field>
          <Field label="Berkas XLSX" htmlFor="m5-file" className="min-w-52" hint="Maks 5 MB">
            <input
              id="m5-file"
              name="file"
              type="file"
              accept=".xlsx"
              required
              onChange={reset}
              disabled={loading}
              className="w-full rounded-lg border border-line bg-panel-2 px-3 py-2 text-xs text-muted file:mr-3 file:rounded-md file:border-0 file:bg-indigo-soft/20 file:px-2.5 file:py-1 file:text-xs file:text-indigo-soft"
            />
          </Field>
          <Button type="submit" disabled={loading || accounts.length === 0}>
            <Upload className="h-4 w-4" aria-hidden />
            {loading ? "Menyinkronkan…" : confirming ? "Konfirmasi pilihan" : "Sinkronkan"}
          </Button>
          <div className="w-full space-y-2">
            {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
            {report && <Mt5ImportResult report={report} loading={loading} />}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
