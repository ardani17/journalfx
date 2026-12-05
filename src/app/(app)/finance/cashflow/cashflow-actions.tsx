"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/misc";
import { Field, Input, Select } from "@/components/ui/field";
import { D } from "@/lib/money";
import { formatLocalizedNumber, parseIdrInput } from "@/lib/number-input";

interface CategoryOption {
  id: string;
  name: string;
}

export function CashflowActions({
  categories,
  initialOpenExpense = false,
}: {
  categories: CategoryOption[];
  initialOpenExpense?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(initialOpenExpense);
  const [kind, setKind] = useState<"EXPENSE" | "INCOME">("EXPENSE");
  const [amount, setAmount] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (initialOpenExpense) {
      router.replace("/finance/cashflow", { scroll: false });
    }
  }, [initialOpenExpense, router]);

  function openDialog() {
    setError(null);
    setKind("EXPENSE");
    setAmount("");
    setCategoryId("");
    setDescription("");
    setOpen(true);
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (loading) return;
    const parsedAmount = parseIdrInput(amount);
    if (parsedAmount === null || D(parsedAmount).lte(0)) {
      setError("Masukkan jumlah IDR lebih dari 0");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/finance/transactions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind,
          amount: parsedAmount,
          categoryId: kind === "EXPENSE" && categoryId ? categoryId : undefined,
          description: description.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setError(json.error ?? "Gagal menyimpan");
        return;
      }
      setOpen(false);
      setAmount("");
      setCategoryId("");
      setDescription("");
      router.refresh();
    } catch {
      setError("Tidak dapat menghubungi server");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Button size="sm" disabled={loading} onClick={openDialog}>
        <Plus className="h-3.5 w-3.5" aria-hidden /> Catat Transaksi
      </Button>
      <Dialog open={open} dismissible={!loading} onClose={() => setOpen(false)} title="Catat Transaksi Keuangan">
        <form onSubmit={handleSubmit} className="space-y-3">
          <p className="rounded-lg border border-line-soft bg-panel-2/60 px-3 py-2 text-xs text-muted">
            Khusus pemasukan dan pengeluaran harian. Pembayaran hutang dicatat di menu Hutang dan pencairan WD di menu Penarikan Dana agar tidak tercatat ganda.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Jenis" htmlFor="cf-kind">
              <Select
                id="cf-kind"
                name="kind"
                value={kind}
                disabled={loading}
                onChange={(e) => {
                  const next = e.target.value as "EXPENSE" | "INCOME";
                  setKind(next);
                  if (next === "INCOME") setCategoryId("");
                }}
              >
                <option value="EXPENSE">Pengeluaran</option>
                <option value="INCOME">Pemasukan</option>
              </Select>
            </Field>
            <Field label="Jumlah (IDR)" htmlFor="cf-amt">
              <Input
                id="cf-amt"
                name="amount"
                type="text"
                inputMode="decimal"
                maxLength={24}
                required
                value={amount}
                disabled={loading}
                placeholder="cth. 250.000"
                onChange={(e) => setAmount(e.target.value)}
                onBlur={() => {
                  const parsed = parseIdrInput(amount);
                  if (parsed !== null && D(parsed).gt(0)) setAmount(formatLocalizedNumber(parsed));
                }}
              />
            </Field>
          </div>
          {kind === "EXPENSE" ? (
            <Field label="Kategori Kebutuhan Bulanan" htmlFor="cf-cat">
              <Select
                id="cf-cat"
                name="categoryId"
                value={categoryId}
                disabled={loading}
                onChange={(e) => setCategoryId(e.target.value)}
              >
                <option value="">Tanpa kategori</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </Select>
            </Field>
          ) : null}
          <Field label="Keterangan" htmlFor="cf-desc">
            <Input
              id="cf-desc"
              name="description"
              maxLength={200}
              value={description}
              disabled={loading}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="cth. belanja mingguan atau bayar listrik"
            />
          </Field>
          {error ? <p className="text-xs text-loss" role="alert">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" type="button" disabled={loading} onClick={() => setOpen(false)}>Batal</Button>
            <Button type="submit" disabled={loading}>{loading ? "Menyimpan…" : "Simpan"}</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
