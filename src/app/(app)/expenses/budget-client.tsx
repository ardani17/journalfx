"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowUpRight, Pencil, Plus, Trash2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Dialog, Progress } from "@/components/ui/misc";
import { D, fmtIDRExact } from "@/lib/money";
import { formatLocalizedNumber, parseIdrInput } from "@/lib/number-input";
import { cn } from "@/lib/utils";

interface Cat {
  id: string;
  name: string;
  plannedAmount: string;
  spent: string;
  isActive: boolean;
}

type CategoryDialogState = { mode: "add" } | { mode: "edit"; category: Cat } | null;

const desktopGridCols = "md:grid-cols-[minmax(0,1.5fr)_repeat(3,minmax(0,1fr))_76px]";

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
    if (!catDialog || loading) return;
    const amount = parseIdrInput(catAmount);
    if (amount === null || amount.startsWith("-")) {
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

  const activeCategories = categories.filter((c) => c.isActive);
  const extraSpent = D(uncategorizedSpent);
  const totalPlanned = activeCategories.reduce((s, c) => s.plus(D(c.plannedAmount)), D(0));
  const totalSpent = activeCategories.reduce((s, c) => s.plus(D(c.spent)), D(0)).plus(extraSpent);
  const hasAnyRows = activeCategories.length > 0 || extraSpent.gt(0);

  return (
    <>
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <h2 id="budget-details" className="text-sm font-semibold">Rincian Kebutuhan Bulanan</h2>
        <div className="flex flex-wrap gap-2">
          <Link
            href="/finance/cashflow?catat=pengeluaran"
            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-panel px-3 text-xs text-ink transition-colors hover:border-[#3d4a66] hover:bg-panel-2 focus-visible:outline-2 focus-visible:outline-primary sm:flex-none"
          >
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>Catat di Arus Kas</span>
          </Link>
          <Button size="sm" className="flex-1 sm:flex-none" onClick={openAddCategory}>
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>Tambah Kategori</span>
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="p-0" role="table" aria-labelledby="budget-details">
          <div
            role="row"
            className={cn(
              "sr-only rounded-t-[13px] border-b border-line bg-panel-2/60 text-[11px] font-medium uppercase tracking-wide text-faint md:not-sr-only md:grid md:items-center md:gap-3 md:px-4 md:py-2.5",
              desktopGridCols,
            )}
          >
            <span role="columnheader">Kategori</span>
            <span role="columnheader" className="text-right">Terencana</span>
            <span role="columnheader" className="text-right">Terpakai</span>
            <span role="columnheader">Progres</span>
            <span role="columnheader" className="sr-only">Tindakan</span>
          </div>

          {!hasAnyRows ? (
            <div role="row" className="px-4 py-10 text-center text-sm text-faint">
              <div role="cell" aria-colspan={5}>Belum ada kategori — tambahkan kebutuhan bulanan Anda.</div>
            </div>
          ) : (
            <div role="rowgroup" className="divide-y divide-line-soft">
              {activeCategories.map((c) => {
                const planned = D(c.plannedAmount);
                const spent = D(c.spent);
                const pct = planned.gt(0) ? spent.div(planned).times(100).toNumber() : 0;
                const overspent = spent.gt(planned);
                return (
                  <div
                    key={c.id}
                    role="row"
                    className={cn(
                      "grid grid-cols-2 gap-x-3 gap-y-2 p-4 transition-colors hover:bg-panel-2/40 md:items-center md:gap-3 md:px-4 md:py-3",
                      desktopGridCols,
                    )}
                  >
                    <div role="rowheader" className="col-start-1 row-start-1 self-center md:col-auto md:row-auto">
                      <p className="wrap-anywhere text-sm font-medium text-ink md:text-xs">{c.name}</p>
                    </div>

                    <div role="cell" className="col-start-1 row-start-2 wrap-anywhere md:col-auto md:row-auto md:text-right">
                      <span aria-hidden className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terencana</span>
                      <span className="tnum text-xs text-ink">{fmtIDRExact(planned)}</span>
                    </div>

                    <div role="cell" className="col-start-2 row-start-2 wrap-anywhere text-right md:col-auto md:row-auto">
                      <span aria-hidden className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terpakai</span>
                      <span className={cn("tnum text-xs", overspent ? "font-semibold text-loss" : "text-ink")}>
                        {fmtIDRExact(spent)}
                      </span>
                    </div>

                    <div role="cell" className="col-span-2 row-start-3 md:col-span-1 md:row-auto">
                      <div className="flex items-center gap-2.5">
                        <Progress
                          value={Math.min(pct, 100)}
                          tone={pct > 100 ? "loss" : undefined}
                          className="h-1.5 min-w-0 flex-1 md:max-w-28"
                          label={c.name}
                        />
                        <span className="tnum shrink-0 text-[11px] text-faint">{pct.toFixed(0)}%</span>
                      </div>
                    </div>

                    <div role="cell" className="col-start-2 row-start-1 flex items-center justify-end gap-1 self-center md:col-auto md:row-auto">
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
                  role="row"
                  className={cn(
                    "grid grid-cols-2 items-center gap-x-3 gap-y-1 bg-panel-2/25 p-4 md:gap-3 md:px-4 md:py-2.5",
                    desktopGridCols,
                  )}
                >
                  <div role="rowheader">
                    <p className="text-xs font-medium text-muted">Tanpa kategori / kategori nonaktif</p>
                  </div>
                  <div role="cell" className="sr-only text-right text-xs text-faint md:not-sr-only">—</div>
                  <div role="cell" className="wrap-anywhere text-right">
                    <span aria-hidden className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terpakai</span>
                    <span className="tnum text-xs font-medium text-ink">{fmtIDRExact(extraSpent)}</span>
                  </div>
                  <div role="cell" aria-colspan={2} className="col-span-2 text-[11px] text-faint">
                    Tercatat di periode ini di luar kategori aktif
                  </div>
                </div>
              ) : null}

              <div
                role="row"
                className={cn(
                  "grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-b-[13px] bg-primary/5 p-4 md:items-center md:gap-3 md:px-4 md:py-3",
                  desktopGridCols,
                )}
              >
                <p role="rowheader" className="col-span-2 text-xs font-bold text-ink md:col-span-1">Total</p>
                <div role="cell" className="wrap-anywhere md:text-right">
                  <span aria-hidden className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terencana</span>
                  <span className="tnum text-xs font-bold text-primary">{fmtIDRExact(totalPlanned)}</span>
                </div>
                <div role="cell" className="wrap-anywhere text-right">
                  <span aria-hidden className="block text-[10px] uppercase tracking-wide text-faint md:hidden">Terpakai</span>
                  <span className="tnum text-xs font-bold text-ink">{fmtIDRExact(totalSpent)}</span>
                </div>
                <div role="cell" aria-colspan={2} className="sr-only">—</div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={catDialog !== null}
        dismissible={!loading}
        onClose={() => setCatDialog(null)}
        title={catDialog?.mode === "edit" ? "Edit Kategori Kebutuhan" : "Tambah Kategori Kebutuhan"}
      >
        <form onSubmit={handleSaveCategory} className="space-y-3">
          <p className="text-xs text-muted">
            Khusus biaya hidup rutin bulanan. Cicilan hutang dikelola terpisah di menu Hutang agar tidak terhitung ganda.
          </p>
          <Field label="Nama Kategori" htmlFor="bc-name">
            <Input
              id="bc-name"
              name="name"
              required
              minLength={2}
              maxLength={60}
              value={catName}
              disabled={loading}
              onChange={(e) => setCatName(e.target.value)}
              placeholder="cth. Kebutuhan Dapur"
            />
          </Field>
          <Field label="Nominal Bulanan (IDR)" htmlFor="bc-amt">
            <Input
              id="bc-amt"
              name="plannedAmount"
              type="text"
              inputMode="decimal"
              maxLength={24}
              required
              value={catAmount}
              disabled={loading}
              placeholder="cth. 3.000.000"
              onChange={(e) => setCatAmount(e.target.value)}
              onBlur={() => {
                const parsed = parseIdrInput(catAmount);
                if (parsed !== null && !parsed.startsWith("-")) setCatAmount(formatLocalizedNumber(parsed));
              }}
            />
          </Field>
          {catDialog !== null && error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" type="button" disabled={loading} onClick={() => setCatDialog(null)}>Batal</Button>
            <Button type="submit" disabled={loading}>{loading ? "Menyimpan…" : "Simpan"}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        dismissible={!loading}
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
              <Button variant="secondary" type="button" disabled={loading} onClick={() => setDeleteTarget(null)}>Batal</Button>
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
    </>
  );
}
