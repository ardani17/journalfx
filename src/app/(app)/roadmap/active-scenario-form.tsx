"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field, Select } from "@/components/ui/field";

interface ScenarioOption {
  id: string;
  name: string;
}

const goalPrefix = "goal:";

export function ActiveScenarioForm({ userId, active, options, activeGoal, goalOptions }: {
  userId: string;
  active: ScenarioOption | null;
  options: ScenarioOption[];
  activeGoal: ScenarioOption | null;
  goalOptions: ScenarioOption[];
}) {
  const router = useRouter();
  const current = activeGoal ? goalPrefix + activeGoal.id : active?.id ?? "";
  const [selection, setSelection] = useState(current);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);

  async function apply(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || selection === current) return;
    setError(null);
    setSaving(true);
    try {
      const choice = selection.startsWith(goalPrefix)
        ? { goalScenarioId: selection.slice(goalPrefix.length) }
        : { scenarioId: selection || null };
      const response = await fetch("/api/roadmap", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-roadmap-account": userId },
        body: JSON.stringify(choice),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) {
        setError(body.error ?? "Gagal menerapkan skenario");
        return;
      }
      startRefresh(() => router.refresh());
    } catch {
      setError("Tidak dapat menghubungi server");
    } finally {
      setSaving(false);
    }
  }

  const pending = saving || refreshing;
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <p className="text-xs text-muted">Rencana aktif <strong className="ml-1 text-ink">{activeGoal?.name ?? active?.name ?? "Pengaturan project"}</strong></p>
        <form onSubmit={apply} className="flex flex-wrap items-end gap-3">
          <Field label="Skenario Compounding" htmlFor="roadmap-scenario" className="w-full min-w-0 sm:w-auto sm:max-w-full sm:min-w-56">
            <Select id="roadmap-scenario" value={selection} disabled={pending}
              onChange={(event) => setSelection(event.target.value)}>
              <option value="">Gunakan pengaturan proyek</option>
              {goalOptions.length > 0 && (
                <optgroup label="Simulasi Monte Carlo">
                  {goalOptions.map(({ id, name }) => <option key={id} value={goalPrefix + id}>{name}</option>)}
                </optgroup>
              )}
              {options.length > 0 && (
                <optgroup label="Skenario lama">
                  {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </optgroup>
              )}
            </Select>
          </Field>
          <Button type="submit" disabled={pending || selection === current}>
            {pending ? "Menerapkan…" : "Terapkan"}
          </Button>
          <Link className="inline-flex min-h-10 items-center text-xs text-primary hover:underline" href="/simulator">
            Buka Simulasi Compounding
          </Link>
        </form>
        {error && <p className="text-xs text-loss" role="alert">{error}</p>}
      </CardContent>
    </Card>
  );
}
