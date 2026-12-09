"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { WithdrawalStatus } from "@/generated/prisma/browser";
import { CheckCircle2, Pencil, Wallet, XCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input, Textarea, Select } from "@/components/ui/field";
import { Dialog, MutationForm } from "@/components/ui/misc";
import { Table, TableWrap, TBody, TD, THead, TH, TR, EmptyRow } from "@/components/ui/table";
import { D, Decimal, fmtIDR, fmtNum, fmtUSD, fmtUSDdelta } from "@/lib/money";
import { fmtDateID } from "@/lib/dates";
import { formatFxEstimate, parseConversionAmount, type JisdorQuote } from "@/lib/finance/exchange";
import { JisdorRateNote } from "@/components/finance/jisdor-rate-note";
import { WithdrawalGuide } from "./withdrawal-guide";
import { withdrawalStatusLabel } from "@/lib/trading-labels";

interface Props {
  accounts: { id: string; name: string; balanceUsd: string }[];
  completionAccounts: { id: string; name: string }[];
  rec: {
    eligible: string;
    recommended: string;
    profitOnlyCap: string;
    needsCap: string | null;
    cashCap: string;
    zeroReasons: string[];
    warnings: string[];
    caps: { byRatio: boolean; byNeeds: boolean; byCash: boolean; byPeriodProfit: boolean; byEligibility: boolean };
  };
  rule: { maxWdRatio: string; needsTargetIdr: string | null; reserveUsd: string };
  cumulativePnl: string;
  hwm: string;
  periodProfit: string;
  periodTaken: string;
  availableCash: string;
  latestFx: JisdorQuote | null;
  history: {
    id: string; accountId: string | null; status: WithdrawalStatus; amountUSD: string; fxRate: string | null;
    receivedAmount: string | null; fees: string | null; note: string | null;
    mt5DealId: string | null;
    canMatchMt5Debit: boolean;
    canRelinkReceipt: boolean;
    canCorrectAccount: boolean;
    createdAt: string; updatedAt: string; completedAt: string | null;
  }[];
}

export function WithdrawalsClient(props: Props) {
  const router = useRouter();
  const [ruleOpen, setRuleOpen] = useState(false);
  const [wdOpen, setWdOpen] = useState(false);
  const [sourceId, setSourceId] = useState("");
  const [amountUsd, setAmountUsd] = useState("");
  const [completeId, setCompleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function call(url: string, method: string, body?: unknown) {
    setError(null);
    setMsg(null);
    setLoading(true);
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setError(json.error ?? "Operasi gagal");
        return null;
      }
      router.refresh();
      return json.data;
    } catch {
      setError("Tidak dapat menghubungi server");
      return null;
    } finally {
      setLoading(false);
    }
  }

  const rec = D(props.rec.recommended);
  const source = props.accounts.find((account) => account.id === sourceId) ?? props.accounts[0];
  const requestLimit = (balanceUsd: string) => Decimal.min(rec, balanceUsd);
  const maxAmount = source ? requestLimit(source.balanceUsd) : D(0);
  const requestAvailable = rec.gt(0) && Boolean(source);
  const blockers = rec.isZero() ? props.rec.zeroReasons : source ? [] : [
    "Belum ada akun sumber aktif dengan sisa saldo minimal $0,01. Periksa saldo di Akun Trading dan pengajuan yang menunggu di riwayat WD.",
  ];
  const amount = parseConversionAmount(amountUsd);
  const previewIdr = amount && amount.gt(0) ? formatFxEstimate(amount, "USD", props.latestFx) : null;
  const completing = props.history.find((w) => w.id === completeId);
  const brokerMatches = completing ? props.history.filter((w) => w.canMatchMt5Debit && w.status === "COMPLETED" &&
    w.receivedAmount === null && (!completing.accountId || completing.accountId === w.accountId) &&
    D(w.amountUSD).eq(completing.amountUSD)) : [];

  return (
    <>
      {/* Recommendation panel */}
      <div className="grid gap-3 lg:grid-cols-[34fr_66fr]">
        <Card className="border-primary/30 panel-gradient">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-primary">
              <Wallet className="h-4 w-4" aria-hidden /> Rekomendasi WD Minggu Ini
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="tnum text-3xl font-extrabold text-primary">{fmtUSD(rec)}</p>
            {props.latestFx ? <p className="tnum text-sm text-ink">{formatFxEstimate(rec, "USD", props.latestFx)}</p> : null}
            {props.rec.warnings.map((w) => (
              <p key={w} className="rounded-lg border border-warn/30 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">⚠ {w}</p>
            ))}
            <div className="flex gap-2">
              <Button
                onClick={() => { setError(null); setAmountUsd(maxAmount.toFixed(2)); setWdOpen(true); }}
                disabled={loading || !requestAvailable}
                aria-describedby={blockers.length ? "wd-blockers" : undefined}
              >
                <Wallet className="h-4 w-4" aria-hidden /> Ajukan WD
              </Button>
              <Button variant="purple" onClick={() => { setError(null); setRuleOpen(true); }}>
                <Pencil className="h-4 w-4" aria-hidden /> Edit Aturan
              </Button>
            </div>
            {blockers.length > 0 ? (
              <div id="wd-blockers" className="space-y-1.5 rounded-lg border border-line bg-panel-2/60 p-2.5 text-xs leading-relaxed">
                <p className="font-medium text-ink">Pengajuan WD belum tersedia</p>
                <ul className="list-disc space-y-1 pl-4 text-muted">
                  {blockers.map((reason) => <li key={reason}>{reason}</li>)}
                </ul>
              </div>
            ) : null}
            <a href="#panduan-wd" className="inline-block rounded text-xs font-medium text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-primary">
              Baca panduan WD
            </a>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Dasar Perhitungan</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
            <Row label="Laba Kumulatif (P&L trading)" value={fmtUSDdelta(props.cumulativePnl)} />
            <Row label="Puncak Laba Kumulatif (HWM)" value={fmtUSD(props.hwm)} />
            <Row label="Laba yang Memenuhi Syarat" value={fmtUSD(props.rec.eligible)} strong />
            <Row label={`Batas Rasio (${fmtNum(Number(props.rule.maxWdRatio), 0)}%)`} value={fmtUSD(props.rec.profitOnlyCap)} />
            <Row label="Batas Kebutuhan Mingguan" value={props.rec.needsCap !== null ? fmtUSD(props.rec.needsCap) : "— (kurs belum ada)"} />
            <Row label="Batas Kas di Atas Cadangan" value={fmtUSD(props.rec.cashCap)} />
            <Row label="Laba Minggu Ini" value={fmtUSDdelta(props.periodProfit)} tone={Number(props.periodProfit) >= 0 ? "pos" : "neg"} />
            <Row label="Jatah WD Terpakai" value={fmtUSD(props.periodTaken)} />
            <Row label="Kas Tersedia" value={fmtUSD(props.availableCash)} />
            <div className="col-span-2 border-t border-line pt-2">
              <JisdorRateNote quote={props.latestFx} />
            </div>
          </CardContent>
        </Card>
      </div>

      {error ? <p className="rounded-lg border border-loss/30 bg-loss/10 px-3 py-2 text-xs text-loss" role="alert">{error}</p> : null}
      {msg ? <p className="rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-primary" role="status">{msg}</p> : null}

      <WithdrawalGuide />

      {/* History */}
      <TableWrap>
        <Table>
          <THead>
            <TR>
              <TH>Dibuat</TH><TH>Status</TH><TH className="text-right">Amount USD</TH>
              <TH className="text-right">Kurs</TH><TH className="text-right">Diterima (IDR)</TH>
              <TH>Selesai</TH><TH />
            </TR>
          </THead>
          <TBody>
            {props.history.length === 0 ? (
              <EmptyRow colSpan={7}>Belum ada penarikan tercatat.</EmptyRow>
            ) : (
              props.history.map((w) => (
                <TR key={w.id}>
                  <TD className="tnum text-xs">{fmtDateID(w.createdAt, "d MMM yyyy")}</TD>
                  <TD>
                    <Badge tone={w.status === "COMPLETED" ? "success" : w.status === "REQUESTED" ? "info" : w.status === "CANCELLED" ? "danger" : "warn"}>
                      {withdrawalStatusLabel[w.status]}
                    </Badge>
                    {w.mt5DealId && <p className="mt-1 text-xs text-muted">MT5 · {w.note ?? w.mt5DealId}</p>}
                  </TD>
                  <TD className="tnum text-right text-xs font-semibold">{fmtUSD(w.amountUSD)}</TD>
                  <TD className="tnum text-right text-xs">{w.fxRate ? fmtNum(Number(w.fxRate), 0) : "—"}</TD>
                  <TD className="tnum text-right text-xs">{w.receivedAmount ? fmtIDR(w.receivedAmount) : "—"}</TD>
                  <TD className="tnum text-xs text-muted">{w.completedAt ? fmtDateID(w.completedAt, "d MMM yyyy") : "—"}</TD>
                  <TD className="text-right">
                    {w.status === "REQUESTED" || w.status === "RECOMMENDED" ? (
                      <span className="flex justify-end gap-1">
                        <Button variant="secondary" size="sm" onClick={() => { setError(null); setCompleteId(w.id); }}>
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> Selesai
                        </Button>
                        <Button variant="danger" size="sm" onClick={() => call(`/api/withdrawals/${w.id}/cancel`, "POST")} aria-label="Batalkan">
                          <XCircle className="h-3.5 w-3.5" aria-hidden />
                        </Button>
                      </span>
                    ) : w.canRelinkReceipt ? (
                      <Button variant="secondary" size="sm" disabled={loading} onClick={() => {
                        const dealId = window.prompt("Masukkan nomor deal MT5 yang benar. Saldo dan penerimaan IDR tidak berubah.")?.trim();
                        if (!dealId) return;
                        const params = new URLSearchParams({ dealId, expected: w.updatedAt });
                        if (w.canCorrectAccount) {
                          const accounts = props.completionAccounts.map(({ name }, i) => `${i + 1}. ${name}`).join("\n");
                          const answer = window.prompt(`Pilih nomor akun pengganti, atau kosongkan untuk akun saat ini:\n${accounts}`, "");
                          if (answer === null) return;
                          if (answer.trim()) {
                            const account = props.completionAccounts[Number(answer) - 1];
                            if (!account) { setError("Nomor akun tidak valid."); return; }
                            params.set("accountId", account.id);
                          }
                        }
                        void call(`/api/withdrawals/${w.id}/complete?${params}`, "PATCH");
                      }}>Koreksi deal MT5</Button>
                    ) : null}
                  </TD>
                </TR>
              ))
            )}
          </TBody>
        </Table>
      </TableWrap>
      {/* Rules dialog */}
      <Dialog open={ruleOpen} onClose={() => setRuleOpen(false)} title="Edit Aturan WD Dinamis">
        <MutationForm
          action={async (fd) => {
            const okDone = await call("/api/withdrawals/rules", "PUT", {
              maxWdRatio: fd.get("maxWdRatio"),
              needsTargetIdr: fd.get("needsTargetIdr") || null,
              reserveUsd: fd.get("reserveUsd"),
            });
            if (okDone) {
              setRuleOpen(false);
              setMsg("Aturan WD diperbarui (riwayat versi tetap tersimpan).");
            }
          }}
          className="space-y-3"
        >
          <Field label="Batas Penarikan (% dari laba yang memenuhi syarat)" htmlFor="wr-ratio">
            <Input id="wr-ratio" name="maxWdRatio" type="number" min="1" max="100" step="0.5" defaultValue={Number(props.rule.maxWdRatio)} required />
          </Field>
          <Field label="Kebutuhan Bulanan (IDR)" htmlFor="wr-needs" hint="Dikonversi mingguan ×12/52 saat rekomendasi">
            <Input id="wr-needs" name="needsTargetIdr" type="number" min="0" step="1000" defaultValue={props.rule.needsTargetIdr ? Number(props.rule.needsTargetIdr) : ""} />
          </Field>
          <Field label="Cadangan Kas (USD)" htmlFor="wr-reserve" hint="Balance minimum yang harus tersisa">
            <Input id="wr-reserve" name="reserveUsd" type="number" min="0" step="0.01" defaultValue={Number(props.rule.reserveUsd)} required />
          </Field>
          <WithdrawalError error={error} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setRuleOpen(false)}>Batal</Button>
            <Button type="submit" disabled={loading}>Simpan Aturan</Button>
          </div>
        </MutationForm>
      </Dialog>

      {/* Request dialog */}
      <Dialog open={wdOpen} onClose={() => setWdOpen(false)} title="Ajukan Penarikan">
        <MutationForm
          action={async (fd) => {
            const done = await call("/api/withdrawals", "POST", {
              amountUsd: fd.get("amountUsd"),
              accountId: fd.get("accountId"),
              note: fd.get("note") || undefined,
            });
            if (done) {
              setWdOpen(false);
              setMsg("WD diajukan — lengkapi kurs & dana diterima saat eksekusi di broker selesai.");
            }
          }}
          className="space-y-3"
        >
          <Field label="Akun Sumber" htmlFor="wd-account">
            <Select id="wd-account" name="accountId" value={source?.id ?? ""} required onChange={(event) => {
              const account = props.accounts.find((item) => item.id === event.target.value);
              if (!account) return;
              setSourceId(account.id);
              const limit = requestLimit(account.balanceUsd);
              if (amount?.gt(limit)) setAmountUsd(limit.toFixed(2));
            }}>
              {props.accounts.map((account) => (
                <option key={account.id} value={account.id}>{account.name} ({fmtUSD(account.balanceUsd)})</option>
              ))}
            </Select>
          </Field>
          <Field label="Jumlah (USD)" htmlFor="wd-amt" hint={`Maksimum untuk akun ini ${fmtUSD(maxAmount)}`}>
            <Input id="wd-amt" name="amountUsd" type="number" min="0.01" max={maxAmount.toFixed(2)} step="0.01" value={amountUsd} onChange={(event) => setAmountUsd(event.target.value)} required />
          </Field>
          <output htmlFor="wd-amt" className="tnum block text-xs text-muted">
            Estimasi pencairan: {previewIdr ?? "—"}
          </output>
          <Field label="Catatan" htmlFor="wd-note">
            <Textarea id="wd-note" name="note" rows={2} />
          </Field>
          <WithdrawalError error={error} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setWdOpen(false)}>Batal</Button>
            <Button type="submit" disabled={loading || !requestAvailable}>Ajukan</Button>
          </div>
        </MutationForm>
      </Dialog>

      {/* Complete dialog */}
      <Dialog open={completeId !== null} onClose={() => setCompleteId(null)} title="Selesaikan WD — Rekonsiliasi">
        <MutationForm
          action={async (fd) => {
            if (!completeId) return;
            const brokerMatch = fd.get("mt5DealId");
            if (typeof brokerMatch === "string" && brokerMatch && brokerMatch !== "new" &&
                !window.confirm(`Tautkan penerimaan IDR ke deal MT5 ${brokerMatch}? Pastikan ini transfer yang sama.`)) return;
            const done = await call(`/api/withdrawals/${completeId}/complete`, "POST", {
              accountId: fd.get("accountId") || undefined,
              mt5DealId: brokerMatch === "new" ? null : brokerMatch || undefined,
              fxRate: fd.get("fxRate"),
              receivedAmount: fd.get("receivedAmount"),
              fees: fd.get("fees") || undefined,
              note: fd.get("note") || undefined,
            });
            if (done) {
              setCompleteId(null);
              setMsg("WD selesai: ledger terposting, kurs tersimpan, dan pemasukan pribadi tercatat.");
            }
          }}
          className="space-y-3"
        >
          <p className="text-xs leading-relaxed text-muted">
            Catat kurs aktual, dana yang benar-benar diterima, dan biaya transfer. Snapshot kurs
            bersifat historis dan tidak dapat diubah.
          </p>
          {completing && !completing.accountId && <Field label="Akun sumber" htmlFor="wc-account">
            <Select id="wc-account" name="accountId" defaultValue="" key={completeId}>
              <option value="">Tentukan dari deal jika hanya ada satu kecocokan</option>
              {props.completionAccounts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </Select>
          </Field>}
          <Field label="Nomor deal MT5" htmlFor="wc-mt5" hint="Masukkan nomor dari laporan untuk memakai debit yang sudah dicatat. Kosongkan untuk memeriksa kecocokan.">
            <Input id="wc-mt5" name="mt5DealId" list="wc-mt5-matches" inputMode="numeric" pattern="[1-9][0-9]{0,19}|new" key={completeId} />
            <datalist id="wc-mt5-matches">
              {brokerMatches.map((w) => <option key={w.id} value={w.mt5DealId ?? ""} label={w.completedAt ? fmtDateID(w.completedAt, "d MMM yyyy") : undefined} />)}
              <option value="new" label="Penarikan berbeda — catat debit baru" />
            </datalist>
          </Field>
          <Field label="Kurs USDIDR" htmlFor="wc-fx">
            <Input id="wc-fx" name="fxRate" type="number" min="1" step="0.0001" placeholder="15800" required />
          </Field>
          <Field label="Dana Diterima (IDR)" htmlFor="wc-recv">
            <Input id="wc-recv" name="receivedAmount" type="number" min="0" step="0.01" required />
          </Field>
          <Field label="Biaya Transfer (IDR)" htmlFor="wc-fees">
            <Input id="wc-fees" name="fees" type="number" min="0" step="0.01" />
          </Field>
          <Field label="Catatan" htmlFor="wc-note">
            <Textarea id="wc-note" name="note" rows={2} placeholder="no. referensi broker/bank" />
          </Field>
          <WithdrawalError error={error} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setCompleteId(null)}>Batal</Button>
            <Button type="submit" disabled={loading}>Selesaikan</Button>
          </div>
        </MutationForm>
      </Dialog>
    </>
  );
}

function WithdrawalError({ error }: { error: string | null }) {
  return error ? <p className="text-xs text-loss" role="alert">{error}</p> : null;
}

function Row({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: "pos" | "neg" }) {
  return (
    <div className="flex items-center justify-between border-b border-line-soft py-1.5">
      <span className="text-faint">{label}</span>
      <span className={`tnum ${strong ? "font-bold text-primary" : tone === "pos" ? "text-primary" : tone === "neg" ? "text-loss" : "font-medium text-ink"}`}>{value}</span>
    </div>
  );
}
