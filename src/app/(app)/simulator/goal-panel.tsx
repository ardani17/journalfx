"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { CalendarDays, ChevronDown, Dices, RotateCcw, Settings2, Shield, Target, TrendingUp, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/field";
import { formatFxEstimate, type JisdorQuote } from "@/lib/finance/exchange";
import {
  formatGoalChance, goalExitChances, goalFields, goalInitialExpectancy, goalNumericKeys, goalPathCount, goalPresets, goalSchema,
  type GoalField, type GoalInput, type GoalOptions,
} from "@/lib/finance/goal-compounding";
import { monteCarloEquityStorageKey, parseMonteCarloEquity } from "@/lib/finance/trading-capital";
import { D, fmtNum } from "@/lib/money";
import { normalizeNumericInput } from "@/lib/number-input";
import { GoalResults, goalCard, type GoalCurrency } from "./goal-results";
import { formatTarget, parseSimulationNumber } from "./simulator-input";
import { useGoalSimulation } from "./use-goal-simulation";

const amountFields = ["capital", "target", "withdrawalAmount", "withdrawalFloor", "feeAmount"] as const;
const amountKeys = new Set<GoalField>(amountFields);
const fallbackRate = 18_400;
const inputStyle = "h-8 rounded-lg border-[#1e2634] bg-[#161d29] px-2.5 text-xs font-mono text-slate-100 focus:border-cyan-500/70 focus:ring-cyan-500/30";
const selectStyle = `${inputStyle} pr-7 font-sans`;

const fieldHelp: Record<GoalField, string> = {
  capital: "Saldo akun saat simulasi dimulai. Laba, rugi, dan risiko trade pertama dihitung dari saldo ini.",
  target: "Saldo akun yang ingin dicapai. Simulasi berhenti saat saldo setelah penarikan mencapai target ini.",
  tradesPerDay: "Rata-rata jumlah transaksi dalam satu hari trading. Jika diisi 3, maka 30 trade setara 10 hari trading. Angka ini juga memengaruhi jadwal penarikan.",
  maxTrades: "Batas jumlah transaksi untuk setiap jalur simulasi. Jalur bisa berhenti lebih cepat jika target tercapai atau saldo turun ke 10% modal awal atau kurang.",
  risk: "Porsi saldo yang berisiko hilang jika satu trade kalah. Jika saldo Rp10 juta dan risiko 1%, kerugiannya Rp100.000 sebelum biaya.",
  rewardRisk: "Perbandingan laba saat TP dengan kerugian saat SL. Isi 2 untuk rasio 1:2. Jika risikonya Rp100.000, TP menghasilkan Rp200.000 dan SL merugi Rp100.000, sebelum biaya.",
  winRate: "Peluang satu trade ditutup di Take Profit (TP). Jika diisi 55%, rata-ratanya sekitar 55 dari 100 trade ditutup di TP. SL+ tidak termasuk dalam angka ini.",
  withdrawalRate: "Bagian dari laba pada periode tersebut yang ditarik. Jika labanya Rp200.000 dan porsinya 25%, nominal penarikan yang dihitung adalah Rp50.000, dengan tetap mengikuti saldo minimum.",
  withdrawalAmount: "Nominal yang ingin ditarik setiap periode. Penarikan dibatasi oleh laba periode tersebut dan saldo minimum yang harus tersisa.",
  withdrawalFloor: "Saldo yang harus tersisa setelah penarikan. Jika saldo Rp1.100.000 dan batasnya Rp1.000.000, penarikan maksimal Rp100.000, selama labanya cukup.",
  feeRate: "Perkiraan biaya dan selisih harga eksekusi, dihitung dari saldo sebelum trade. Jika saldo Rp10 juta dan tarifnya 0,05%, biayanya Rp5.000 per trade.",
  feeAmount: "Nominal tetap yang dipotong pada setiap trade, baik saat menang maupun kalah.",
  throttleAt: "Persentase penurunan dari puncak performa trading yang memicu pengurangan risiko. Simulator mengukur drawdown dari hasil trade sebelum penarikan laba.",
};

type GoalForm = Record<GoalField, string>;
const exitFields = {
  breakEvenRate: { label: "Break Even (% trade non-TP)", path: "breakEvenRate", error: "Masukkan peluang 0–100%, maksimal 4 angka desimal." },
  slPlusRate: { label: "SL+ (% trade non-TP)", path: "slPlus.rate", error: "Masukkan peluang 0–100%, maksimal 4 angka desimal." },
  slPlusR: { label: "Laba terkunci SL+ (R)", path: "slPlus.r", error: "Laba SL+ harus lebih dari 0R dan kurang dari target TP." },
} as const;

function initialExits(input: GoalInput) {
  return {
    breakEven: input.breakEvenRate !== undefined,
    slPlus: input.slPlus !== undefined,
    breakEvenRate: formatTarget(input.breakEvenRate ?? 20),
    slPlusRate: formatTarget(input.slPlus?.rate ?? 10),
    slPlusR: input.slPlus ? formatTarget(input.slPlus.r) : undefined,
  };
}

function parseExitRate(value: string, saved?: number) {
  // Existing plans keep their original precision; constrain only newly entered rates.
  const normalized = normalizeNumericInput(value);
  if (normalized === undefined) return null;
  if (saved !== undefined && D(normalized).eq(saved)) return saved;
  return (normalized.split(".")[1]?.replace(/0+$/, "").length ?? 0) <= 4 ? parseSimulationNumber(normalized) ?? null : null;
}

function formatAmount(value: number, factor: number) {
  return formatTarget(D(value).times(factor));
}

function initialForm(input: GoalInput, factor = 1): GoalForm {
  return Object.fromEntries(goalNumericKeys.map((key) => [key, formatAmount(input[key], amountKeys.has(key) ? factor : 1)])) as GoalForm;
}

function initialOptions({ market, withdrawalSchedule, withdrawalType, feeType, throttle }: GoalInput): GoalOptions {
  return { market, withdrawalSchedule, withdrawalType, feeType, throttle };
}

export function GoalPanel({ initial, initialSeed, userId, quote, title }: {
  initial: GoalInput;
  initialSeed: number;
  userId: string;
  quote: JisdorQuote | null;
  title: string;
}) {
  const router = useRouter();
  const [form, setForm] = useState(() => initialForm(initial));
  const [options, setOptions] = useState(() => initialOptions(initial));
  const [exits, setExits] = useState(() => initialExits(initial));
  const [currency, setCurrency] = useState<GoalCurrency>("USD");
  const [rate, setRate] = useState(() => Number(quote?.rate) || fallbackRate);
  const [rateText, setRateText] = useState(() => formatTarget(rate));
  const [seed, setSeed] = useState(initialSeed);
  const [preset, setPreset] = useState<string>();
  const [applying, setApplying] = useState(false);
  const [navigating, startNavigation] = useTransition();
  const [applyError, setApplyError] = useState<string>();
  const panel = useRef<HTMLElement>(null);

  const factor = currency === "IDR" ? rate : 1;
  const numericValues = Object.fromEntries(goalNumericKeys.map((key) => {
    if (!amountKeys.has(key)) return [key, parseSimulationNumber(form[key], key === "maxTrades")];
    const value = normalizeNumericInput(form[key], true);
    return [key, value === undefined ? undefined : D(value).div(factor).toNumber()];
  }));
  const tp = typeof numericValues.rewardRisk === "number" && numericValues.rewardRisk >= goalFields.rewardRisk.min ? numericValues.rewardRisk : initial.rewardRisk;
  const slPlusR = exits.slPlusR ?? formatTarget(tp <= 0.5 ? tp / 2 : 0.5);
  const parsed = goalSchema.safeParse({
    ...numericValues, ...options,
    ...(exits.breakEven ? { breakEvenRate: parseExitRate(exits.breakEvenRate, initial.breakEvenRate) } : {}),
    ...(exits.slPlus ? { slPlus: { rate: parseExitRate(exits.slPlusRate, initial.slPlus?.rate), r: parseSimulationNumber(slPlusR) } } : {}),
    withdrawalRate: options.withdrawalSchedule !== "NONE" && options.withdrawalType === "PERCENT" ? numericValues.withdrawalRate : initial.withdrawalRate,
    withdrawalAmount: options.withdrawalSchedule !== "NONE" && options.withdrawalType === "FIXED" ? numericValues.withdrawalAmount : initial.withdrawalAmount,
    withdrawalFloor: options.withdrawalSchedule !== "NONE" ? numericValues.withdrawalFloor : initial.withdrawalFloor,
    feeRate: options.feeType === "PERCENT" ? numericValues.feeRate : initial.feeRate,
    feeAmount: options.feeType === "FIXED" ? numericValues.feeAmount : initial.feeAmount,
    throttleAt: options.throttle ? numericValues.throttleAt : initial.throttleAt,
  });
  const input = parsed.success ? parsed.data : null;
  const { completed, current, isPending } = useGoalSimulation(input, seed);
  const rateNumber = parseSimulationNumber(rateText, true);
  const validRate = rateNumber !== undefined && rateNumber >= 1 && rateNumber <= 1e9;
  const canExport = current?.result !== undefined && (currency === "USD" || (validRate && rateNumber === rate));
  const canApply = canExport && !applying && !navigating;

  useEffect(() => {
    if (window.location.hash !== "#monte-carlo") return;
    const frame = requestAnimationFrame(() => {
      try {
        const storageKey = monteCarloEquityStorageKey(userId);
        const capital = parseMonteCarloEquity(sessionStorage.getItem(storageKey));
        sessionStorage.removeItem(storageKey);
        if (capital !== undefined) setForm((current) => ({ ...current, capital: formatTarget(capital) }));
      } catch {
        // A browser without session storage starts with the project balance.
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [userId]);

  function convertForm(from: number, to: number) {
    if (from === to) return;
    setForm((current) => {
      const next = { ...current };
      for (const name of amountFields) {
        const value = normalizeNumericInput(current[name], true);
        if (value !== undefined) next[name] = formatTarget(D(value).div(from).times(to));
      }
      return next;
    });
  }

  function updateRate() {
    if (!validRate) return;
    convertForm(rate, rateNumber);
    setRate(rateNumber);
    setRateText(formatTarget(rateNumber));
  }

  function chooseCurrency(next: GoalCurrency) {
    const nextRate = next === "IDR" ? rate : 1;
    convertForm(factor, nextRate);
    setCurrency(next);
  }

  function load(next: GoalInput, id?: string) {
    setPreset(id);
    setForm(initialForm(next, id ? factor : 1));
    setOptions(initialOptions(next));
    setExits(initialExits(next));
    if (!id) setCurrency("USD");
  }

  function option<K extends keyof GoalOptions>(name: K, value: GoalOptions[K]) {
    setPreset(undefined);
    setOptions((current) => ({ ...current, [name]: value }));
  }

  function update(name: GoalField, value: string) {
    setPreset(undefined);
    setForm((current) => ({ ...current, [name]: value }));
  }

  async function applyToRoadmap() {
    if (!canApply || !input) return;
    setApplying(true);
    setApplyError(undefined);
    let leaving = false;
    const navigationWatch = new AbortController();
    const { signal } = navigationWatch;
    window.addEventListener("popstate", () => { leaving = true; }, { signal });
    document.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (link && (!link.target || link.target === "_self") && link.origin === window.location.origin
        && !link.hasAttribute("download") && (link.pathname !== window.location.pathname || link.search !== window.location.search)) leaving = true;
    }, { signal, capture: true });
    try {
      const response = await fetch("/api/roadmap", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-roadmap-account": userId },
        body: JSON.stringify({ goalPlan: { input, seed } }),
      });
      const body = await response.json();
      if (response.ok && body.ok) {
        if (window.location.pathname === "/roadmap") router.refresh();
        else if (!leaving && panel.current) startNavigation(() => router.push("/roadmap"));
        return;
      }
      setApplyError(body.error ?? "Gagal menerapkan simulasi ke Roadmap");
    } catch {
      setApplyError("Tidak dapat menghubungi server");
    } finally {
      navigationWatch.abort();
      setApplying(false);
    }
  }

  function field(name: GoalField, showHelp = true) {
    const meta = goalFields[name];
    const id = `goal-${name}`;
    const amount = amountKeys.has(name);
    const invalid = !parsed.success && parsed.error.issues.some((issue) => issue.path[0] === name);
    const description = amount && !invalid && currency === "USD" && typeof numericValues[name] === "number"
      ? formatFxEstimate(numericValues[name], "USD", quote)?.replace("≈ Rp", "≈ Rp ") : null;
    const range = `${formatTarget(meta.min * (amount ? factor : 1))}–${formatTarget(meta.max * (amount ? factor : 1))}`;
    return <Field key={name} label={meta.label + (amount ? ` (${currency})` : "")} htmlFor={id}>
      <Input id={id} className={inputStyle} inputMode={"integer" in meta ? "numeric" : "decimal"}
        aria-invalid={invalid || undefined} aria-describedby={invalid ? `${id}-error` : description ? `${id}-fx` : undefined}
        value={form[name]} onChange={(event) => update(name, event.target.value)} onBlur={() => {
          const value = amount ? normalizeNumericInput(form[name], true) : parseSimulationNumber(form[name], name === "maxTrades");
          if (value !== undefined) setForm((current) => ({ ...current, [name]: formatTarget(value) }));
        }} />
      {description ? <span id={`${id}-fx`} className="break-words text-[10px] text-slate-400">{description}</span> : null}
      {showHelp ? <SettingHelp label={meta.label}>{fieldHelp[name]}</SettingHelp> : null}
      {invalid ? <p id={`${id}-error`} className="text-xs text-loss" role="alert">Masukkan {"integer" in meta ? "bilangan bulat" : "angka"} {range}.</p> : null}
    </Field>;
  }

  function exitToggle(name: "breakEven" | "slPlus", label: string) {
    return <label className="flex items-center gap-2 text-xs text-slate-300">
      <input type="checkbox" className="size-4 shrink-0 accent-cyan-400" checked={exits[name]} onChange={(event) => {
        const checked = event.target.checked;
        setPreset(undefined);
        setExits((previous) => ({ ...previous, [name]: checked }));
      }} />{label}
    </label>;
  }

  const exitRateError = parsed.success ? undefined : parsed.error.issues.find((issue) => issue.path[0] === "exitRates")?.message;

  function exitField(name: keyof typeof exitFields, help?: string) {
    const { label, path, error } = exitFields[name];
    const id = `goal-${name}`;
    const invalid = !parsed.success && parsed.error.issues.some((issue) => issue.path.join(".") === path);
    const combinedError = name !== "slPlusR" && !!exitRateError;
    const description = [invalid ? `${id}-error` : help && `${id}-hint`, combinedError && "goal-exit-rates-error"].filter(Boolean).join(" ");
    return <Field label={label} htmlFor={id}>
      <Input id={id} className={inputStyle} inputMode="decimal" value={name === "slPlusR" ? slPlusR : exits[name]}
        aria-invalid={invalid || combinedError || undefined} aria-describedby={description || undefined}
        onChange={(event) => {
          const value = event.target.value;
          setPreset(undefined);
          setExits((previous) => ({ ...previous, [name]: value }));
        }} />
      {invalid ? <p id={`${id}-error`} className="text-xs text-loss" role="alert">{error}</p>
        : help ? <p id={`${id}-hint`} className="text-[11px] text-faint">{help}</p> : null}
    </Field>;
  }

  const growth = input && input.target / input.capital;
  const chances = input ? goalExitChances(input) : null;
  const expectancy = input && chances ? goalInitialExpectancy(input, chances) : null;

  return (
    <section ref={panel} id="monte-carlo" className="min-w-0 scroll-mt-20 text-slate-100" aria-label="Simulasi target dan risiko">
      <header className={`${goalCard} mb-5 flex flex-wrap items-center justify-between gap-3 px-4 py-3`}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-600 text-white"><Target className="size-5" aria-hidden /></div>
          <div className="min-w-0">
            <h1 className="text-base font-bold tracking-tight text-white sm:text-lg">{title}</h1>
            <p className="text-[11px] text-slate-400">Target saldo, penarikan berkala, dan Monte Carlo</p>
          </div>
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-1.5 overflow-x-auto py-0.5" role="group" aria-label="Preset simulasi">
          {goalPresets.map(({ id, label, input: example }) => <Button key={id} size="sm" variant="outline" aria-pressed={preset === id}
            className={`h-7 shrink-0 px-2 ${preset === id ? "ring-1 ring-inset ring-current" : ""} ${id === "challenge" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" : id === "conservative" ? "text-cyan-300" : "text-amber-300"}`}
            disabled={applying || navigating} onClick={() => load({ ...example, market: options.market }, id)}>{label}</Button>)}
          <Button size="icon" variant="outline" className="size-7 shrink-0 text-slate-300" aria-label="Reset parameter" disabled={applying || navigating} onClick={() => load(initial)}>
            <RotateCcw className="size-3.5" aria-hidden />
          </Button>
        </div>
      </header>

      <div className="grid min-w-0 items-start gap-5 min-[1100px]:grid-cols-[minmax(18rem,1fr)_minmax(0,2fr)]">
        <fieldset disabled={applying || navigating} className={`${goalCard} min-w-0 space-y-3 p-4 sm:p-5`}>
          <div className="space-y-1 border-b border-[#1e2634] pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-xs font-bold tracking-wide text-slate-300 uppercase"><Settings2 className="size-4 text-cyan-400" aria-hidden /> Konfigurasi simulasi</h2>
              <div role="group" aria-label="Mata uang" className="flex rounded-lg border border-[#1e2634] bg-[#090c10] p-0.5">
                {(["USD", "IDR"] as const).map((value) => <Button key={value} size="sm" variant="ghost" aria-pressed={currency === value}
                  className={`h-6 px-2 ${currency === value ? "bg-emerald-500 text-slate-950 hover:bg-emerald-400 hover:text-slate-950" : "text-slate-400"}`}
                  onClick={() => chooseCurrency(value)}>{value} ({value === "USD" ? "$" : "Rp"})</Button>)}
              </div>
            </div>
            <SettingHelp label="mata uang">Pilih dolar AS (USD) atau rupiah (IDR) untuk mengisi nominal dan membaca hasil. Nilai dikonversi mengikuti kurs simulator saat mata uang diganti.</SettingHelp>
          </div>
          {currency === "IDR" ? <Field label="Kurs 1 USD ke IDR" htmlFor="goal-rate" error={!validRate ? "Masukkan kurs antara 1 dan 1 miliar rupiah." : undefined}>
            <Input id="goal-rate" className={inputStyle} inputMode="decimal" value={rateText} aria-invalid={!validRate || undefined}
              onChange={(event) => setRateText(event.target.value)} onBlur={updateRate}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
            <SettingHelp label="kurs 1 USD ke IDR">Nilai 1 dolar AS dalam rupiah. Jika diisi 16.000, modal USD 200 ditampilkan sebagai Rp3.200.000.</SettingHelp>
          </Field> : null}

          <div className="space-y-1 rounded-xl border border-emerald-500/20 bg-gradient-to-r from-emerald-500/10 via-cyan-500/5 to-purple-500/10 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0"><p className="text-xs font-semibold text-white">Goal-Seeking + {goalPathCount}× Monte Carlo</p><p className="text-[10px] text-slate-400">Uji peluang mencapai target</p></div>
              <Button size="sm" className="h-7 shrink-0 bg-emerald-500 px-2.5 hover:bg-emerald-400" disabled={!input} onClick={() => setSeed((previous) => (previous + 0x9e3779b9) >>> 0)}>
                <Dices className="size-3.5" aria-hidden /> Simulasi ulang
              </Button>
            </div>
            <SettingHelp label="simulasi ulang">Simulator mencoba {goalPathCount} urutan hasil trade untuk memperkirakan peluang mencapai target. Simulasi ulang mengacak urutannya dengan pengaturan yang sama.</SettingHelp>
          </div>

          <ConfigGroup icon={<Target className="size-3.5" aria-hidden />} title="Target saldo & waktu" color="text-emerald-400"
            extra={growth ? <span className="font-mono text-emerald-300">{Math.abs(growth) >= 1e9 ? growth.toExponential(1) : fmtNum(growth, growth < 10 ? 1 : 0)}×</span> : null}>
            {field("capital")}{field("target")}{field("tradesPerDay")}{field("maxTrades")}
            <div className="col-span-2 space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                <span className="inline-flex items-center gap-1"><CalendarDays className="size-3.5" aria-hidden /> Kalender pasar</span>
                <div className="flex gap-0.5" role="group" aria-label="Kalender pasar">
                  {(["FOREX", "CRYPTO"] as const).map((market) => <Button key={market} size="sm" variant="ghost" aria-pressed={options.market === market}
                    className={`h-6 px-2 ${options.market === market ? "bg-slate-700 text-white" : "text-slate-400"}`}
                    onClick={() => option("market", market)}>{market === "FOREX" ? "Forex · 5 hari" : "Crypto · 7 hari"}</Button>)}
                </div>
              </div>
              <SettingHelp label="kalender pasar">Simulasi memakai 5 hari trading per minggu untuk Forex dan 7 hari untuk Crypto. Pilihan ini memengaruhi perkiraan durasi serta jadwal penarikan mingguan dan bulanan.</SettingHelp>
            </div>
          </ConfigGroup>

          <ConfigGroup icon={<TrendingUp className="size-3.5" aria-hidden />} title="Parameter trading" color="text-cyan-400"
            extra={expectancy !== null ? <span className={expectancy >= 0 ? "text-emerald-300" : "text-rose-300"}>{expectancy >= 0 ? "+" : ""}{fmtNum(expectancy, 2)}% / trade awal</span> : null}>
            {field("risk")}{field("rewardRisk")}
            <div className="col-span-2 grid grid-cols-[minmax(0,1fr)_5.5rem] items-end gap-x-3 gap-y-1.5">
              <input type="range" min="0" max="100" step="0.1" aria-label="Geser peluang TP" className="mb-2.5 w-full accent-cyan-400"
                value={Math.min(100, Math.max(0, Number(numericValues.winRate ?? initial.winRate)))}
                onChange={(event) => update("winRate", formatTarget(event.target.valueAsNumber))} />
              {field("winRate", false)}
              <div className="col-span-2"><SettingHelp label={goalFields.winRate.label}>{fieldHelp.winRate}</SettingHelp></div>
            </div>
            <div className="col-span-2 space-y-2 border-t border-[#1e2634] pt-2.5">
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {exitToggle("breakEven", "Break Even")}{exitToggle("slPlus", "SL+")}
              </div>
              {exits.breakEven || exits.slPlus ? <>
                <p className="text-[11px] text-slate-400">BE keluar di harga masuk; SL+ mengunci laba. Peluang opsi dihitung dari trade yang tidak mencapai TP (maksimal 4 angka desimal). Biaya tetap dipotong, jadi hasil bersih bisa negatif.</p>
                <div className="grid grid-cols-2 gap-2.5">
                  {exits.breakEven ? exitField("breakEvenRate") : null}
                  {exits.slPlus ? <>{exitField("slPlusRate")}{exitField("slPlusR", exits.slPlusR === undefined ? "1R = risiko per trade. Nilai otomatis mengikuti target TP sampai kamu mengubahnya." : "1R = risiko per trade.")}</> : null}
                </div>
                {exitRateError ? <p id="goal-exit-rates-error" className="text-xs text-rose-300" role="alert">{exitRateError}</p> : null}
                {chances ? <p className="text-[11px] text-slate-300">
                  Peluang akhir: TP {formatGoalChance(chances.TP)} · SL {formatGoalChance(chances.SL)}
                  {exits.breakEven ? ` · BE ${formatGoalChance(chances.BE)}` : ""}
                  {exits.slPlus ? ` · SL+ ${formatGoalChance(chances["SL+"])}` : ""}
                </p> : null}
              </> : null}
            </div>
          </ConfigGroup>

          <ConfigGroup icon={<Wallet className="size-3.5" aria-hidden />} title="Penarikan berkala (WD)" color="text-amber-400">
            <Field label="Jadwal penarikan" htmlFor="goal-withdrawal-schedule" className="col-span-2">
              <Select id="goal-withdrawal-schedule" className={selectStyle} value={options.withdrawalSchedule}
                onChange={(event) => option("withdrawalSchedule", event.target.value as GoalOptions["withdrawalSchedule"])}>
                <option value="NONE">Tanpa penarikan</option><option value="DAILY">Harian</option><option value="WEEKLY">Mingguan</option><option value="MONTHLY">Bulanan</option>
              </Select>
              <SettingHelp label="jadwal penarikan">Menentukan seberapa sering simulator menghitung penarikan dari laba. Jika suatu periode tidak menghasilkan laba, penarikan untuk periode itu dilewati.</SettingHelp>
            </Field>
            {options.withdrawalSchedule !== "NONE" ? <>
              <Field label="Jenis penarikan" htmlFor="goal-withdrawal-type">
                <Select id="goal-withdrawal-type" className={selectStyle} value={options.withdrawalType}
                  onChange={(event) => option("withdrawalType", event.target.value as GoalOptions["withdrawalType"])}>
                  <option value="PERCENT">Persentase laba</option><option value="FIXED">Nominal tetap</option>
                </Select>
                <SettingHelp label="jenis penarikan">Pilih bagian dari laba periode tersebut atau nominal tetap. Kedua pilihan dibatasi oleh laba yang tersedia dan saldo minimum.</SettingHelp>
              </Field>
              {field(options.withdrawalType === "PERCENT" ? "withdrawalRate" : "withdrawalAmount")}
              <div className="col-span-2">{field("withdrawalFloor")}</div>
            </> : null}
          </ConfigGroup>

          <ConfigGroup icon={<Shield className="size-3.5" aria-hidden />} title="Friksi pasar & proteksi akun" color="text-purple-400">
            <Field label="Tipe biaya" htmlFor="goal-fee-type">
              <Select id="goal-fee-type" className={selectStyle} value={options.feeType}
                onChange={(event) => option("feeType", event.target.value as GoalOptions["feeType"])}>
                <option value="PERCENT">Persentase saldo</option><option value="FIXED">Nominal tetap</option>
              </Select>
              <SettingHelp label="tipe biaya">Biaya setiap trade bisa dihitung sebagai persentase saldo akun atau sebagai nominal tetap.</SettingHelp>
            </Field>
            {field(options.feeType === "PERCENT" ? "feeRate" : "feeAmount")}
            <div className="col-span-2 space-y-1.5">
              <label className="flex items-center justify-between gap-2 rounded-lg border border-[#1e2634] bg-[#11161f] px-2.5 py-2 text-xs text-slate-300">
                Kurangi risiko 50% saat drawdown
                <input type="checkbox" role="switch" className="size-4 shrink-0 accent-purple-400" checked={options.throttle}
                  onChange={(event) => option("throttle", event.target.checked)} />
              </label>
              <SettingHelp label="pengurangan risiko saat drawdown">Jika aktif, risiko per trade turun separuh saat penurunan performa mencapai ambang. Risiko dasar 2% menjadi 1% sampai drawdown kembali di bawah ambang.</SettingHelp>
            </div>
            {options.throttle ? field("throttleAt") : null}
          </ConfigGroup>
          {!input ? <p className="text-xs text-amber-300" role="status">Lengkapi parameter untuk memperbarui hasil.</p> : null}
        </fieldset>

        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center justify-end gap-2">
            {applyError && <p className="text-xs text-rose-300" role="alert">{applyError}</p>}
            <Button disabled={!canApply} onClick={applyToRoadmap}>{applying || navigating ? "Menerapkan…" : "Terapkan ke Roadmap"}</Button>
          </div>
          {completed?.result && !current ? <p className="text-xs text-slate-400" role="status">
            {isPending ? "Menghitung ulang. Hasil di bawah masih memakai pengaturan sebelumnya." : "Pengaturan tidak valid. Hasil di bawah masih memakai pengaturan sebelumnya."}
          </p> : null}
          {completed?.result ? <div className="space-y-4" aria-busy={isPending || undefined}>
            <GoalResults result={completed.result} input={completed.input} currency={currency} factor={factor} canExport={canExport} />
          </div> : null}
          {!completed?.result && isPending ? <p className={`${goalCard} p-5 text-sm text-slate-400`} role="status">Menjalankan simulasi…</p> : null}
          {current && !current.result ? <p className={`${goalCard} p-5 text-sm text-rose-300`} role="alert">Simulasi gagal. Pilih Simulasi ulang untuk mencoba lagi.</p> : null}
        </div>
      </div>
    </section>
  );
}

function SettingHelp({ label, children }: { label: string; children: ReactNode }) {
  return <details className="group/help min-w-0">
    <summary className="inline-flex min-h-6 max-w-full cursor-pointer list-none items-center gap-1 rounded text-[11px] leading-snug text-slate-400 hover:text-cyan-300 focus-visible:outline-2 focus-visible:outline-cyan-400 [&::-webkit-details-marker]:hidden">
      <ChevronDown className="size-3 shrink-0 group-open/help:rotate-180" aria-hidden />
      <span className="group-open/help:hidden">Lihat penjelasan</span>
      <span className="hidden group-open/help:inline">Sembunyikan penjelasan</span>
      <span className="sr-only"> untuk {label}</span>
    </summary>
    <p className="mt-1 border-l border-slate-700 pl-2 text-xs leading-relaxed text-slate-300">{children}</p>
  </details>;
}

function ConfigGroup({ icon, title, color, extra, children }: { icon: ReactNode; title: string; color: string; extra?: ReactNode; children: ReactNode }) {
  return <fieldset className="min-w-0 rounded-xl border border-[#1e2634] bg-[#090c10]/70 p-3">
    <legend className="sr-only">{title}</legend>
    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-semibold text-slate-300">
      <span className={`flex items-center gap-1.5 tracking-wide uppercase ${color}`}>{icon}{title}</span>{extra}
    </div>
    <div className="grid grid-cols-2 items-start gap-2.5">{children}</div>
  </fieldset>;
}
