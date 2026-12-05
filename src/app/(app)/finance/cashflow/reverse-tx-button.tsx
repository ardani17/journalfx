"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export function ReverseTxButton({ id }: { id: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleReverse() {
    if (loading) return;
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(`/api/finance/transactions/${id}/reverse`, { method: "POST" });
      const json = await res.json().catch(() => ({ ok: false }));
      if (!res.ok || !json.ok) {
        setError(json.error ?? "Gagal membatalkan");
        return;
      }
      router.refresh();
    } catch {
      setError("Gagal menghubungi server");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="inline-flex flex-col items-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        aria-label="Batalkan transaksi"
        disabled={loading}
        onClick={handleReverse}
      >
        <Undo2 className="h-3.5 w-3.5" aria-hidden />
      </Button>
      {error ? <span role="alert" className="text-[10px] text-loss">{error}</span> : null}
    </div>
  );
}
