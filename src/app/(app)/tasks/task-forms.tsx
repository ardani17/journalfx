"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent } from "react";
import { NewStrategyDialog, type StrategyOption } from "@/components/journal/new-strategy-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldError, Select, Textarea } from "@/components/ui/field";
import type { TaskActivity } from "@/server/services/tasks";
import type { TaskActivityType } from "@/server/services/task-types";

export const statusLabels = {
  PENDING: "Menunggu",
  COMPLETED: "Terlaksana",
  NOT_COMPLETED: "Tidak terlaksana",
} satisfies Record<TaskActivity["status"], string>;

export function useTaskMutation(accountId: string) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function save(url: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body?: object) {
    setPending(true);
    setError("");
    try {
      const response = await fetch(url, {
        method,
        headers: {
          "x-task-account": accountId,
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (response.status === 401 || response.headers.has("x-task-session-changed")) {
        document.body.hidden = true;
        window.location.reload();
        return false;
      }
      const result = await response.json();
      if (!response.ok || !result.ok) {
        setError(result.error ?? "Perubahan gagal disimpan");
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setError("Tidak dapat menghubungi server. Coba lagi.");
      return false;
    } finally {
      setPending(false);
    }
  }

  return { save, pending, error };
}

export function PlanForm({ accountId, date, activity, strategies, types, defaultTypeId = "", onClose }: {
  accountId: string;
  date: string;
  activity?: TaskActivity;
  strategies: StrategyOption[];
  types: TaskActivityType[];
  defaultTypeId?: string;
  onClose: () => void;
}) {
  const id = useId();
  const router = useRouter();
  const submissionId = useRef<string>(null);
  const currentType = activity?.type;
  const [typeId, setTypeId] = useState(activity ? activity.type?.id ?? "" : defaultTypeId);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [strategyId, setStrategyId] = useState(activity?.strategy?.id ?? "");
  const [entryConditions, setEntryConditions] = useState(activity?.entryConditions ?? "");
  const [addedStrategies, setAddedStrategies] = useState<StrategyOption[]>([]);
  const selectedType = types.find((type) => type.id === typeId) ?? (currentType?.id === typeId ? currentType : null);
  const trading = selectedType?.kind === "TRADING";
  const storedStrategyIds = new Set(strategies.map((strategy) => strategy.id));
  const strategyOptions = [...strategies, ...addedStrategies.filter((strategy) => !storedStrategyIds.has(strategy.id))];
  const { save, pending, error } = useTaskMutation(accountId);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const fields = {
      plan: data.get("plan"),
      typeId: selectedType?.id ?? null,
      strategyId: data.get("strategyId") || null,
      entryConditions: data.get("entryConditions"),
    };
    if (activity) {
      if (await save(`/api/tasks/${activity.id}`, "PATCH", { section: "plan", ...fields })) onClose();
    } else {
      submissionId.current ??= crypto.randomUUID();
      if (await save("/api/tasks", "POST", { requestId: submissionId.current, date, ...fields })) onClose();
    }
  }

  return (
    <>
      <form onSubmit={submit} className="space-y-3 rounded-xl border border-line bg-panel-2/45 p-3">
        <fieldset disabled={pending} className="space-y-3">
          <Field label="Rencana kegiatan" htmlFor={`${id}-plan`}>
            <Textarea id={`${id}-plan`} name="plan" defaultValue={activity?.plan} required maxLength={2000} rows={2} />
          </Field>
          <Field label="Jenis kegiatan" htmlFor={`${id}-kind`}>
            <Select id={`${id}-kind`} value={selectedType?.id ?? ""} onChange={(event) => setTypeId(event.target.value)}>
              <option value="">Tanpa jenis</option>
              {types.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
              {currentType?.archivedAt && <option value={currentType.id}>{currentType.name} (dihapus)</option>}
            </Select>
          </Field>
          {trading && (
            <>
              <Field label="Strategi (opsional)" htmlFor={`${id}-strategy`}>
                <Select id={`${id}-strategy`} name="strategyId" value={strategyId} onChange={(event) => setStrategyId(event.target.value)}>
                  <option value="">{strategyOptions.length ? "Tanpa strategi" : "Belum ada strategi"}</option>
                  {strategyOptions.map((strategy) => <option key={strategy.id} value={strategy.id}>{strategy.name}</option>)}
                </Select>
                <Button variant="ghost" size="sm" className="self-start text-primary" aria-haspopup="dialog" onClick={() => setStrategyOpen(true)}>
                  Tambah strategi
                </Button>
              </Field>
              <Field label="Kondisi masuk (opsional)" htmlFor={`${id}-entry`}>
                <Textarea id={`${id}-entry`} name="entryConditions" value={entryConditions} onChange={(event) => setEntryConditions(event.target.value)} maxLength={2000} rows={2} />
              </Field>
            </>
          )}
        </fieldset>
        <FieldError message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={pending}>Batal</Button>
          <Button type="submit" disabled={pending}>Simpan rencana</Button>
        </div>
      </form>
      {strategyOpen && (
        <NewStrategyDialog
          accountId={accountId}
          onClose={() => setStrategyOpen(false)}
          onCreated={(strategy) => {
            setAddedStrategies((options) => [...options, strategy]);
            setStrategyId(strategy.id);
            router.refresh();
          }}
        />
      )}
    </>
  );
}

export function RealizationForm({ accountId, activity, onClose }: { accountId: string; activity: TaskActivity; onClose: () => void }) {
  const id = useId();
  const { save, pending, error } = useTaskMutation(accountId);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const saved = await save(`/api/tasks/${activity.id}`, "PATCH", {
      section: "realization",
      status: data.get("status"),
      actualNotes: data.get("actualNotes"),
    });
    if (saved) onClose();
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-line bg-panel-2/45 p-3">
      <fieldset disabled={pending} className="space-y-3">
        <Field label="Status" htmlFor={`${id}-status`}>
          <Select id={`${id}-status`} name="status" defaultValue={activity.status}>
            {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Catatan realisasi" htmlFor={`${id}-actual`}>
          <Textarea
            id={`${id}-actual`}
            name="actualNotes"
            defaultValue={activity.actualNotes ?? ""}
            maxLength={2000}
            rows={2}
            aria-describedby={activity.kind === "TRADING" ? `${id}-trading-help` : undefined}
          />
          {activity.kind === "TRADING" && (
            <p id={`${id}-trading-help`} className="text-xs text-muted">
              Pilih Terlaksana jika keputusan untuk tidak membuka posisi sesuai rencana. Catat kondisi yang mendasarinya.
            </p>
          )}
        </Field>
      </fieldset>
      <FieldError message={error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={pending}>Batal</Button>
        <Button type="submit" disabled={pending}>Simpan realisasi</Button>
      </div>
    </form>
  );
}

export function ReflectionForm({ accountId, date, reflection }: { accountId: string; date: string; reflection: string | null }) {
  const id = useId();
  const { save, pending, error } = useTaskMutation(accountId);
  const [saved, setSaved] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setSaved(await save("/api/tasks/reflection", "PUT", { date, reflection: data.get("reflection") }));
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label="Langkah perbaikan" htmlFor={id} error={error}>
        <Textarea
          id={id}
          name="reflection"
          defaultValue={reflection ?? ""}
          maxLength={2000}
          rows={3}
          onChange={() => setSaved(false)}
          disabled={pending}
        />
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-primary">{saved ? "Refleksi tersimpan." : ""}</p>
        <Button type="submit" variant="secondary" disabled={pending}>Simpan refleksi</Button>
      </div>
    </form>
  );
}
