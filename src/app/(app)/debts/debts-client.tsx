"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Plus, Trash2, Undo2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input, Select } from "@/components/ui/field";
import { Dialog, MutationForm } from "@/components/ui/misc";
import { fmtIDR } from "@/lib/money";
import { fmtCalendarDateID, fmtDateTimeID } from "@/lib/dates";
import { isRecurringDebt, type DebtSchedule } from "@/lib/finance/debt";
import { normalizeNumericInput } from "@/lib/number-input";

interface DebtPaymentDTO {
  id: string;
  paidAt: string;
  totalAmount: string;
  principalPortion: string;
  interestPortion: string;
  reversed: boolean;
}

interface DebtDTO {
  id: string;
  name: string;
  creditor: string | null;
  status: string;
  principalOriginal: string;
  principalRemaining: string;
  interestRate: string | null;
  installmentAmount: string | null;
  schedule: DebtSchedule;
  dueDate: string | null;
  dueDay: number | null;
  nextDueDate: string | null;
  overdue: boolean;
  projectionNote: string | null;
  payments: DebtPaymentDTO[];
  canDelete: boolean;
}

const scheduleLabels: Record<DebtSchedule, string> = {
  weekly: "Mingguan",
  monthly: "Bulanan",
  yearly: "Tahunan",
  one_time: "Pelunasan satu kali",
  flexible: "Tanpa jatuh tempo",
};

const interestFormatter = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 4 });

function parseMoneyField(raw: FormDataEntryValue | null) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return normalizeNumericInput(trimmed, true) ?? trimmed;
}

function debtTermsFromForm(fd: FormData, isEdit: boolean) {
  const schedule = fd.get("schedule") as DebtSchedule;
  const recurring = isRecurringDebt(schedule);
  const interestMode = fd.get("interestMode");
  const rawInstallment = parseMoneyField(fd.get("installmentAmount"));
  const rawDueDay = fd.get("dueDay");
  const dueDayNum = typeof rawDueDay === "string" && rawDueDay.trim() !== "" ? Number(rawDueDay) : null;
  const name = fd.get("name");
  const creditor = fd.get("creditor");

  return {
    name: typeof name === "string" ? name.trim() : "",
    creditor: (typeof creditor === "string" && creditor.trim()) || (isEdit ? null : undefined),
    repaymentMode: recurring ? "recurring" : schedule,
    installmentFreq: recurring ? schedule : undefined,
    installmentAmount: recurring ? rawInstallment : undefined,
    dueDate: fd.get("dueDate") || null,
    dueDay: schedule === "monthly" ? (dueDayNum ?? (isEdit ? null : undefined)) : undefined,
    interestRate: interestMode === "known" ? fd.get("interestRate") : interestMode === "none" ? 0 : null,
  };
}

function DebtTermsFields({ debt }: { debt?: DebtDTO }) {
  const [schedule, setSchedule] = useState<DebtSchedule | "">(debt?.schedule ?? "");

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Jadwal Pembayaran" htmlFor="d-schedule">
        <Select id="d-schedule" name="schedule" value={schedule} onChange={(e) => setSchedule(e.target.value as DebtSchedule)} required>
          <option value="" disabled>Pilih jadwal</option>
          {Object.entries(scheduleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </Field>
      {schedule && isRecurringDebt(schedule) ? (
        <Field label="Cicilan per Periode (IDR)" htmlFor="d-inst" hint="Kosongkan jika belum diketahui.">
          <Input id="d-inst" name="installmentAmount" type="text" inputMode="decimal"
            defaultValue={debt?.installmentAmount === "0" ? "" : debt?.installmentAmount ?? ""} />
        </Field>
      ) : null}
      {schedule === "monthly" ? (
        <Field label="Tanggal Jatuh Tempo Bulanan (1–31)" htmlFor="d-dueday" hint="Opsional, untuk pengingat bulanan.">
          <Input id="d-dueday" name="dueDay" type="number" min="1" max="31" defaultValue={debt?.dueDay ?? ""} />
        </Field>
      ) : null}
      {schedule === "one_time" || schedule === "yearly" ? (
        <Field key={schedule} label={schedule === "yearly" ? "Tanggal Cicilan Pertama" : "Tanggal Jatuh Tempo"}
          htmlFor="d-due" hint={schedule === "yearly" ? "Opsional, untuk pengingat tahunan." : undefined}>
          <Input id="d-due" name="dueDate" type="date" defaultValue={debt?.schedule === schedule ? debt.dueDate ?? "" : ""}
            required={schedule === "one_time"} />
        </Field>
      ) : null}
      <DebtInterestFields interestRate={debt?.interestRate} />
    </div>
  );
}

function DebtInterestFields({ interestRate }: { interestRate?: string | null }) {
  const [interestMode, setInterestMode] = useState(
    interestRate == null ? "unknown" : Number(interestRate) === 0 ? "none" : "known",
  );

  return (
    <>
      <Field label="Bunga" htmlFor="d-interest-mode">
        <Select id="d-interest-mode" name="interestMode" value={interestMode} onChange={(e) => setInterestMode(e.target.value)}>
          <option value="unknown">Belum diketahui</option>
          <option value="none">Tanpa bunga</option>
          <option value="known">Ada bunga</option>
        </Select>
      </Field>
      {interestMode === "known" ? (
        <Field label="Bunga per Tahun (%)" htmlFor="d-rate">
          <Input id="d-rate" name="interestRate" type="number" min="0.0001" max="1000" step="0.0001"
            defaultValue={Number(interestRate) > 0 ? interestRate ?? "" : ""} required />
        </Field>
      ) : null}
    </>
  );
}

export function DebtsClient({ debts, timezone }: { debts: DebtDTO[]; timezone: string }) {
  const router = useRouter();
  const [debtForm, setDebtForm] = useState<{ kind: "add" } | { kind: "edit"; id: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DebtDTO | null>(null);
  const [payFor, setPayFor] = useState<string | null>(null);
  const [reverseTarget, setReverseTarget] = useState<{ debt: DebtDTO; payment: DebtPaymentDTO } | null>(null);
  const [cashflowCandidates, setCashflowCandidates] = useState<{ id: string; description: string | null; currency: string }[]>([]);
  const [cashflowId, setCashflowId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const debtToEdit = debtForm?.kind === "edit" ? debts.find((debt) => debt.id === debtForm.id) : undefined;
  const paymentDebt = debts.find((debt) => debt.id === payFor);

  async function submit(url: string, method: string, close: () => void, body?: unknown) {
    if (loading) return;
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        if (res.status === 409 && Array.isArray(json.details?.cashflowCandidates)) {
          setCashflowCandidates(json.details.cashflowCandidates);
        }
        setError(json.error ?? "Gagal menyimpan");
        return;
      }
      close();
      router.refresh();
    } catch {
      setError("Tidak dapat menghubungi server");
    } finally {
      setLoading(false);
    }
  }

  function paymentRow(debt: DebtDTO, payment: DebtPaymentDTO) {
    const date = fmtDateTimeID(payment.paidAt, timezone);
    const amount = fmtIDR(payment.totalAmount);
    return (
      <div key={payment.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
        <p className={`tnum min-w-0 ${payment.reversed ? "line-through opacity-60" : ""}`}>
          <time dateTime={payment.paidAt}>{date}</time> — {amount}
          <span className="text-faint"> (pokok {fmtIDR(payment.principalPortion)}, bunga {fmtIDR(payment.interestPortion)})</span>
        </p>
        {payment.reversed ? (
          <span className="text-[10px] text-faint">Dibatalkan</span>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px] text-muted hover:text-loss"
            disabled={loading}
            aria-label={`Batalkan pembayaran ${amount}, ${date}, ${debt.name}`}
            onClick={() => {
              setError(null);
              setCashflowCandidates([]);
              setCashflowId("");
              setReverseTarget({ debt, payment });
            }}
          >
            <Undo2 className="h-3 w-3" aria-hidden /> Batalkan
          </Button>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Rencana Pelunasan</h2>
        <Button size="sm" disabled={loading} onClick={() => { setError(null); setDebtForm({ kind: "add" }); }}>
          <Plus className="h-3.5 w-3.5" aria-hidden /> Tambah Hutang
        </Button>
      </div>

      {debts.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-faint">
            Belum ada hutang tercatat. Catat hutang untuk melacak pelunasan dari profit trading.
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {debts.map((d) => {
            const pct = Number(d.principalOriginal) > 0 ? ((Number(d.principalOriginal) - Number(d.principalRemaining)) / Number(d.principalOriginal)) * 100 : 0;
            const recurring = isRecurringDebt(d.schedule);
            const olderPayments = d.payments.slice(3);
            const interest = d.interestRate === null ? "Belum diketahui"
              : Number(d.interestRate) === 0 ? "Tanpa bunga" : `${interestFormatter.format(Number(d.interestRate))}% per tahun`;
            return (
              <Card key={d.id} id={`debt-${d.id}`} className="min-w-0">
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-words">
                      {d.name}
                      {d.creditor ? <span className="ml-1.5 text-xs font-normal text-faint">· {d.creditor}</span> : null}
                    </span>
                    <Badge tone={d.status === "PAID" ? "success" : "danger"}>{d.status === "PAID" ? "LUNAS" : "AKTIF"}</Badge>
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2 text-xs">
                  <div className="grid grid-cols-3 gap-2">
                    <div className="min-w-0"><p className="text-[10px] text-faint">Pokok Awal</p><p className="tnum break-words font-semibold">{fmtIDR(d.principalOriginal)}</p></div>
                    <div className="min-w-0"><p className="text-[10px] text-faint">Sisa Pokok</p><p className="tnum break-words font-semibold text-loss">{fmtIDR(d.principalRemaining)}</p></div>
                    <div className="min-w-0">
                      <p className="text-[10px] text-faint">Bunga</p>
                      <p className="tnum break-words font-semibold">{interest}</p>
                    </div>
                  </div>
                  <div className="rounded-lg border border-line-soft bg-panel-2/50 px-2.5 py-1.5 text-[11px] text-muted">
                    <p>
                      <span className="font-semibold text-ink">{scheduleLabels[d.schedule]}</span>
                      {recurring ? ` · ${Number(d.installmentAmount) > 0 ? fmtIDR(d.installmentAmount) : "Nominal cicilan belum diketahui"}` : null}
                    </p>
                    {d.nextDueDate ? (
                      <p className={d.overdue ? "font-semibold text-loss" : undefined}>
                        {d.overdue ? "Lewat jatuh tempo · " : d.schedule === "yearly" && d.status === "PAID" ? "Cicilan pertama · " : "Jatuh tempo · "}
                        {fmtCalendarDateID(d.nextDueDate)}
                      </p>
                    ) : recurring && d.dueDay ? <p>Jatuh tempo tanggal {d.dueDay} setiap bulan</p> : null}
                    {d.projectionNote ? <p>{d.projectionNote}</p> : null}
                  </div>
                  {d.payments.length > 0 ? (
                    <div className="space-y-1">
                      <p className="text-[10px] uppercase tracking-wide text-faint">Pembayaran Terakhir</p>
                      {d.payments.slice(0, 3).map((payment) => paymentRow(d, payment))}
                      {olderPayments.length > 0 ? (
                        <details>
                          <summary className="cursor-pointer text-[11px] font-medium text-muted focus-visible:outline-2 focus-visible:outline-primary">
                            Riwayat pembayaran lainnya ({olderPayments.length})
                          </summary>
                          <div className="mt-1 space-y-1">
                            {olderPayments.map((payment) => paymentRow(d, payment))}
                          </div>
                        </details>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="flex flex-wrap justify-end gap-2 pt-1">
                    {d.canDelete ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-muted hover:text-loss"
                        disabled={loading}
                        aria-label={`Hapus ${d.name}`}
                        onClick={() => { setError(null); setDeleteTarget(d); }}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden /> Hapus
                      </Button>
                    ) : null}
                    <Button size="sm" variant="secondary" disabled={loading}
                      onClick={() => { setError(null); setDebtForm({ kind: "edit", id: d.id }); }}>
                      Edit Ketentuan
                    </Button>
                    <Button size="sm" disabled={loading || d.status === "PAID"} onClick={() => { setError(null); setPayFor(d.id); }}>
                      <Plus className="h-3.5 w-3.5" aria-hidden /> Catat Pembayaran
                    </Button>
                  </div>
                  <div className="text-right">
                    <span className="tnum text-[10px] text-faint">{pct.toFixed(1)}% lunas</span>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={debtForm !== null} onClose={() => setDebtForm(null)} title={debtToEdit ? "Edit Ketentuan Hutang" : "Tambah Hutang"}>
        {debtForm ? <MutationForm key={debtToEdit?.id ?? "add"} action={(fd) => {
          const terms = debtTermsFromForm(fd, Boolean(debtToEdit));
          if (terms.name.length < 2) {
            setError("Nama hutang minimal 2 karakter");
            return;
          }
          if (debtToEdit) {
            return submit(`/api/debts/${debtToEdit.id}`, "PATCH", () => setDebtForm(null), terms);
          } else {
            return submit("/api/debts", "POST", () => setDebtForm(null), {
              ...terms,
              principalOriginal: parseMoneyField(fd.get("principalOriginal")) ?? fd.get("principalOriginal"),
            });
          }
        }} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Nama" htmlFor="d-name">
              <Input id="d-name" name="name" required minLength={2} maxLength={80}
                defaultValue={debtToEdit?.name ?? ""} placeholder="Mis. Pinjaman dari teman" />
            </Field>
            <Field label="Kreditor" htmlFor="d-creditor">
              <Input id="d-creditor" name="creditor" maxLength={80}
                defaultValue={debtToEdit?.creditor ?? ""} placeholder="Opsional" />
            </Field>
          </div>
          {!debtToEdit ? (
            <Field label="Pokok (IDR)" htmlFor="d-principal">
              <Input id="d-principal" name="principalOriginal" type="text" inputMode="decimal" required placeholder="cth. 3.000.000" />
            </Field>
          ) : null}
          <DebtTermsFields debt={debtToEdit} />
          {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setDebtForm(null)}>Batal</Button>
            <Button type="submit" disabled={loading}>Simpan</Button>
          </div>
        </MutationForm> : null}
      </Dialog>

      <Dialog open={deleteTarget !== null} onClose={() => setDeleteTarget(null)} title="Hapus Hutang">
        {deleteTarget ? (
          <div className="space-y-3">
            <p className="text-sm">
              Hapus catatan hutang <strong>{deleteTarget.name}</strong>?
            </p>
            <p className="text-xs text-muted">
              Hanya hutang tanpa riwayat pembayaran yang dapat dihapus.
            </p>
            {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" type="button" onClick={() => setDeleteTarget(null)}>Batal</Button>
              <Button
                variant="danger"
                type="button"
                disabled={loading}
                onClick={() => void submit(`/api/debts/${deleteTarget.id}`, "DELETE", () => setDeleteTarget(null))}
              >
                {loading ? "Menghapus…" : "Hapus Hutang"}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog open={paymentDebt !== undefined} onClose={() => setPayFor(null)} title="Catat Pembayaran Hutang">
        {paymentDebt ? <MutationForm key={paymentDebt.id} action={(fd) => {
          return submit(`/api/debts/${paymentDebt.id}/payments`, "POST", () => setPayFor(null), {
            totalAmount: parseMoneyField(fd.get("totalAmount")) ?? fd.get("totalAmount"),
            interestPortion: parseMoneyField(fd.get("interestPortion")) ?? 0,
            feePortion: parseMoneyField(fd.get("feePortion")) ?? 0,
            note: fd.get("note") || undefined,
          });
        }} className="space-y-3">
          <p className="rounded-lg border border-line-soft bg-panel-2/60 px-3 py-2 text-xs text-muted">
            Pembayaran ini otomatis tercatat sebagai pengeluaran di Arus Kas — tidak perlu dicatat ulang di menu Arus Kas.
          </p>
          <p className="text-xs text-muted">Sisa pokok {fmtIDR(paymentDebt.principalRemaining)}</p>
          <Field label="Total Pembayaran (IDR)" htmlFor="p-total">
            <Input id="p-total" name="totalAmount" type="text" inputMode="decimal" required placeholder="cth. 500.000" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            {paymentDebt.interestRate === null || Number(paymentDebt.interestRate) !== 0 ? (
              <Field label="Porsi Bunga (IDR)" htmlFor="p-int">
                <Input id="p-int" name="interestPortion" type="text" inputMode="decimal" defaultValue="0" />
              </Field>
            ) : null}
            <Field label="Porsi Biaya (IDR)" htmlFor="p-fee">
              <Input id="p-fee" name="feePortion" type="text" inputMode="decimal" defaultValue="0" />
            </Field>
            <Field label="Catatan" htmlFor="p-note"><Input id="p-note" name="note" maxLength={300} /></Field>
          </div>
          {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setPayFor(null)}>Batal</Button>
            <Button type="submit" disabled={loading}>Simpan Pembayaran</Button>
          </div>
        </MutationForm> : null}
      </Dialog>

      <Dialog open={reverseTarget !== null} dismissible={!loading} onClose={() => setReverseTarget(null)} title="Batalkan Pembayaran Hutang">
        {reverseTarget ? (
          <div className="space-y-3">
            <p className="text-sm">
              Batalkan pembayaran <strong>{fmtIDR(reverseTarget.payment.totalAmount)}</strong> untuk hutang{" "}
              <strong>{reverseTarget.debt.name}</strong>?
            </p>
            <p className="text-xs text-muted">
              Sisa pokok hutang akan dikembalikan dan pengeluaran terkait di Arus Kas otomatis dibatalkan.
            </p>
            {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
            {cashflowCandidates.length > 0 ? (
              <Field label="Transaksi Arus Kas yang tepat" htmlFor="debt-cashflow-match" hint="Pilih hanya jika cocok dengan catatan pembayaran Anda.">
                <Select id="debt-cashflow-match" value={cashflowId} disabled={loading} onChange={(e) => setCashflowId(e.target.value)}>
                  <option value="">Pilih transaksi</option>
                  {cashflowCandidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.description ?? "Tanpa keterangan"} · {candidate.currency} · {candidate.id}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" type="button" disabled={loading} onClick={() => setReverseTarget(null)}>Batal</Button>
              <Button
                variant="danger"
                type="button"
                disabled={loading || (cashflowCandidates.length > 0 && !cashflowId)}
                onClick={() =>
                  void submit(
                    `/api/debts/${reverseTarget.debt.id}/payments/${reverseTarget.payment.id}/reverse`,
                    "POST",
                    () => setReverseTarget(null),
                    cashflowId ? { cashflowId } : undefined,
                  )
                }
              >
                {loading ? "Membatalkan…" : "Batalkan Pembayaran"}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
