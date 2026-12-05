"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Pencil, Plus, Trash2, Wallet } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/field";
import { Dialog, Progress } from "@/components/ui/misc";
import { D, fmtIDR } from "@/lib/money";
import { formatLocalizedNumber, normalizeNumericInput } from "@/lib/number-input";
import { cn } from "@/lib/utils";

interface Cat {
  id: string;
  name: string;
  plannedAmount: string;
  spent: string;
  isActive: boolean;
}

type CategoryDialogState = { mode: "add" } | { mode: "edit"; category: Cat } | null;

function formatIdrTyping(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\d[\d.]*$/.test(trimmed)) {
    const digits = trimmed.replaceAll(".", "");
    if (digits.length <= 15) return formatLocalizedNumber(digits);
  }
  return raw;
}

function parseIdrInput(raw: string) {
  const normalized = normalizeNumericInput(raw, true);
  if (normalized === undefined) return null;
  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  return num;
}

const desktopGridCols =
  "md:grid-cols-[minmax(0,1.5fr)_minmax(115px,0.9fr)_minmax(115px,0.9fr)_minmax(150px,1.1fr)_76px]";

export function BudgetClient({
  categories,
  uncategorizedSpent = "0",
}: {
  categories: Cat[];
  uncategorizedSpent?: string;
}) {
  const router = useRouter();
  const [catDialog, setCatDialog] = useState<CategoryDialogState>(null);
  const [catName, setCatName] = useState("");
  const [catAmount, setCatAmount] = useState("");

  const [deleteTarget, setDeleteTarget] = useState<Cat | null>(null);

  const [txOpen, setTxOpen] = useState(false);
  const [txKind, setTxKind] = useState<"EXPENSE" | "INCOME">("EXPENSE");
  const [txAmount, setTxAmount] = useState("");
  const [txCategoryId, setTxCategoryId] = useState("");
  const [txDesc, setTxDesc] = useState("");

  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  function openAddCategory() {
    setError(null);
    setCatName("");
    setCatAmount("");
    setCatDialog({ mode: "add" });
  }

  function openEditCategory(category: Cat) {
    setError(null);
    setCatName(category.name);
    setCatAmount(formatLocalizedNumber(category.plannedAmount));
    setCatDialog({ mode: "edit", category });
  }

  function openDeleteCategory(category: Cat) {
    setError(null);
    setDeleteTarget(category);
  }

  function openTxDialog() {
    setError(null);
    setTxKind("EXPENSE");
    setTxAmount("");
    setTxCategoryId("");
    setTxDesc("");
    setTxOpen(true);
  }

  async function submit(url: string, method: string, close: () => void, body?: unknown) {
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

  function handleSaveCategory(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!catDialog) return;
    const amount = parseIdrInput(catAmount);
    if (amount === null || amount < 0) {
      setError("Masukkan nominal bulanan IDR yang valid");
      return;
    }
    if (catDialog.mode === "edit") {
      void submit("/api/budget/categories", "PATCH", () => setCatDialog(null), {
        id: catDialog.category.id,
        name: catName,
        plannedAmount: amount,
      });
      return;
    }
    void submit("/api/budget/categories", "POST", () => setCatDialog(null), {
      name: catName,
      plannedAmount: amount,
    });
  }

  function handleSaveTransaction(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const amount = parseIdrInput(txAmount);
    if (amount === null || amount <= 0) {
      setError("Masukkan jumlah IDR lebih dari 0");
      return;
    }
    void submit("/api/finance/transactions", "POST", () => setTxOpen(false), {
      kind: txKind,
      amount,
      description: txDesc.trim() || undefined,
      categoryId: txKind === "EXPENSE" && txCategoryId ? txCategoryId : undefined,
    });
  }

  const activeCategories = categories.filter((c) => c.isActive);
  const extraSpent = D(uncategorizedSpent);
  const totalPlanned = activeCategories.reduce((s, c) => s.plus(D(c.plannedAmount)), D(0));
  const totalSpent = activeCategories.reduce((s, c) => s.plus(D(c.spent)), D(0)).plus(extraSpent);
  const hasAnyRows = activeCategories.length > 0 || extraSpent.gt(0);

  return (
    <>
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-sm font-semibold">Rincian Kebutuhan Bulanan</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" className="flex-1 sm:flex-none" onClick={openTxDialog}>
            <Wallet className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>Catat Pengeluaran/Pemasukan</span>
          </Button>
          <Button size="sm" className="flex-1 sm:flex-none" onClick={openAddCategory}>
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>Tambah Kategori</span>
          </Button>
        </div>
      </div>

      <Card className="overflow-hidden">
        <CardContent className="p-0">
          <div
            aria-hidden
            className={cn(
              "hidden border-b border-line bg-panel-2/60 px-4 py-2.5 text-[11px] font-medium uppercase tracking-wide text-faint md:grid md:items-center md:gap-3",
              desktopGridCols,
            )}
          >
            <span>Kategori</span>
            <span className="text-right">Terencana</span>
            <span className="text-right">Terpakai</span>
            <span>Progres</span>
            <span className="sr-only">Tindakan</span>
          </div>

          {!hasAnyRows ? (
            <div className="px-4 py-10 text-center text-sm text-faint">
              Belum ada kategori — tambahkan kebutuhan bulanan Anda.
            </div>
          ) : (
            <div className="divide-y divide-line-soft">
              {activeCategories.map((c) => {
                const planned = D(c.plannedAmount);
                const spent = D(c.spent);
                const pct = planned.gt(0) ? spent.div(planned).times(100).toNumber() : 0;
                const overspent = spent.gt(planned);
                return (
                  <div
                    key={c.id}
                    role="group"
                    aria-label={c.name}
                    className={cn(
                      "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 p-4 transition-colors hover:bg-panel-2/40 md:items-center md:gap-3 md:px-4 md:py-3",
                      desktopGridCols,
                    )}
                  >
                    <div className="col-start-1 row-start-1 min-w-0 self-center md:col-auto md:row-auto">
                      <p className="break-words text-sm font-medium text-ink md:text-xs">{c.name}</p>
                    </div>

                    <div className="col-start-1 row-start-2 min-w-0 md:col-auto md:row-auto md:text-right">
                      <span className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terencana</span>
                      <span className="tnum text-xs text-ink">{fmtIDR(planned)}</span>
                    </div>

                    <div className="col-start-2 row-start-2 text-right md:col-auto md:row-auto">
                      <span className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terpakai</span>
                      <span className={cn("tnum text-xs", overspent ? "font-semibold text-loss" : "text-ink")}>
                        {fmtIDR(spent)}
                      </span>
                    </div>

                    <div className="col-span-2 row-start-3 md:col-span-1 md:row-auto">
                      <div className="flex items-center gap-2.5">
                        <Progress
                          value={Math.min(pct, 100)}
                          tone={pct > 100 ? "loss" : undefined}
                          className="h-1.5 flex-1 md:w-28 md:flex-none"
                          label={c.name}
                        />
                        <span className="tnum shrink-0 text-[11px] text-faint">{pct.toFixed(0)}%</span>
                      </div>
                    </div>

                    <div className="col-start-2 row-start-1 flex items-center justify-end gap-1 self-center md:col-auto md:row-auto">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        aria-label={`Edit ${c.name}`}
                        onClick={() => openEditCategory(c)}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted hover:text-loss"
                        aria-label={`Hapus ${c.name}`}
                        onClick={() => openDeleteCategory(c)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                    </div>
                  </div>
                );
              })}

              {extraSpent.gt(0) ? (
                <div
                  role="group"
                  aria-label="Pengeluaran tanpa kategori"
                  className={cn(
                    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 bg-panel-2/25 p-4 md:gap-3 md:px-4 md:py-2.5",
                    desktopGridCols,
                  )}
                >
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-muted">Tanpa kategori / kategori nonaktif</p>
                  </div>
                  <div className="hidden text-right text-xs text-faint md:block">—</div>
                  <div className="text-right">
                    <span className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terpakai</span>
                    <span className="tnum text-xs font-medium text-ink">{fmtIDR(extraSpent)}</span>
                  </div>
                  <div className="col-span-2 text-[11px] text-faint md:col-span-2">
                    Tercatat di periode ini di luar kategori aktif
                  </div>
                </div>
              ) : null}

              <div
                className={cn(
                  "grid grid-cols-2 gap-x-3 gap-y-1.5 bg-primary/5 p-4 md:items-center md:gap-3 md:px-4 md:py-3",
                  desktopGridCols,
                )}
              >
                <p className="col-span-2 text-xs font-bold text-ink md:col-span-1">Total</p>
                <div className="min-w-0 md:text-right">
                  <span className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terencana</span>
                  <span className="tnum text-xs font-bold text-primary">{fmtIDR(totalPlanned)}</span>
                </div>
                <div className="text-right">
                  <span className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terpakai</span>
                  <span className="tnum text-xs font-bold text-ink">{fmtIDR(totalSpent)}</span>
                </div>
                <div className="hidden md:col-span-2 md:block" />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={catDialog !== null}
        onClose={() => setCatDialog(null)}
        title={catDialog?.mode === "edit" ? "Edit Kategori Kebutuhan" : "Tambah Kategori Kebutuhan"}
      >
        <form onSubmit={handleSaveCategory} className="space-y-3">
          <Field label="Nama Kategori" htmlFor="bc-name">
            <Input
              id="bc-name"
              name="name"
              required
              minLength={2}
              maxLength={60}
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
              placeholder="cth. Kebutuhan Dapur"
            />
          </Field>
          <Field label="Nominal Bulanan (IDR)" htmlFor="bc-amt">
            <Input
              id="bc-amt"
              name="plannedAmount"
              type="text"
              inputMode="numeric"
              maxLength={24}
              required
              value={catAmount}
              placeholder="cth. 3.000.000"
              onChange={(e) => setCatAmount(formatIdrTyping(e.target.value))}
              onBlur={() => {
                const parsed = normalizeNumericInput(catAmount, true);
                if (parsed !== undefined && D(parsed).gte(0)) setCatAmount(formatLocalizedNumber(parsed));
              }}
            />
          </Field>
          {catDialog !== null && error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" type="button" onClick={() => setCatDialog(null)}>Batal</Button>
            <Button type="submit" disabled={loading}>{loading ? "Menyimpan…" : "Simpan"}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="Hapus Kategori Kebutuhan"
      >
        {deleteTarget ? (
          <div className="space-y-3">
            <p className="text-sm">
              Hapus kategori <strong>{deleteTarget.name}</strong> dari anggaran bulan ini?
            </p>
            <p className="text-xs text-muted">
              Riwayat pengeluaran yang sudah tercatat tetap tersimpan di Arus Kas.
            </p>
            {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" type="button" onClick={() => setDeleteTarget(null)}>Batal</Button>
              <Button
                variant="danger"
                type="button"
                disabled={loading}
                onClick={() =>
                  void submit(
                    `/api/budget/categories?id=${encodeURIComponent(deleteTarget.id)}`,
                    "DELETE",
                    () => setDeleteTarget(null),
                  )
                }
              >
                {loading ? "Menghapus…" : "Hapus Kategori"}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog open={txOpen} onClose={() => setTxOpen(false)} title="Catat Pemasukan / Pengeluaran">
        <form onSubmit={handleSaveTransaction} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Jenis" htmlFor="tx-kind">
              <Select
                id="tx-kind"
                name="kind"
                value={txKind}
                onChange={(e) => {
                  const next = e.target.value as "EXPENSE" | "INCOME";
                  setTxKind(next);
                  if (next === "INCOME") setTxCategoryId("");
                }}
              >
                <option value="EXPENSE">Pengeluaran</option>
                <option value="INCOME">Pemasukan</option>
              </Select>
            </Field>
            <Field label="Jumlah (IDR)" htmlFor="tx-amt">
              <Input
                id="tx-amt"
                name="amount"
                type="text"
                inputMode="numeric"
                maxLength={24}
                required
                value={txAmount}
                placeholder="cth. 250.000"
                onChange={(e) => setTxAmount(formatIdrTyping(e.target.value))}
                onBlur={() => {
                  const parsed = normalizeNumericInput(txAmount, true);
                  if (parsed !== undefined && D(parsed).gt(0)) setTxAmount(formatLocalizedNumber(parsed));
                }}
              />
            </Field>
          </div>
          {txKind === "EXPENSE" ? (
            <Field label="Kategori" htmlFor="tx-cat">
              <Select
                id="tx-cat"
                name="categoryId"
                value={txCategoryId}
                onChange={(e) => setTxCategoryId(e.target.value)}
              >
                <option value="">Tanpa kategori</option>
                {activeCategories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </Select>
            </Field>
          ) : null}
          <Field label="Keterangan" htmlFor="tx-desc">
            <Input
              id="tx-desc"
              name="description"
              maxLength={200}
              value={txDesc}
              onChange={(e) => setTxDesc(e.target.value)}
              placeholder="cth. belanja mingguan"
            />
          </Field>
          {txOpen && error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" type="button" onClick={() => setTxOpen(false)}>Batal</Button>
            <Button type="submit" disabled={loading}>{loading ? "Menyimpan…" : "Simpan"}</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
