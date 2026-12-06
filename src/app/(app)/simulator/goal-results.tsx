"use client";

import { Activity, ChartArea, Clock, Hourglass, Sparkles, TriangleAlert, Trophy, Wallet, type LucideIcon } from "lucide-react";
import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { goalPathCount, goalRuinFloor, type GoalInput, type GoalResult } from "@/lib/finance/goal-compounding";
import { formatGoalDuration } from "@/lib/finance/goal-duration";
import { fmtIDR, fmtNum, fmtUSD } from "@/lib/money";
import { GoalHistory } from "./goal-history";

export type GoalCurrency = "USD" | "IDR";
export const goalCard = "rounded-2xl border border-[#1e2634] bg-[#11161f] shadow-lg";
const compact = new Intl.NumberFormat("id-ID", { notation: "compact", maximumFractionDigits: 1 });

const tones = {
  green: { color: "text-emerald-300", pill: "bg-emerald-500/15 text-emerald-300", banner: "border-emerald-500/30 bg-emerald-500/10" },
  amber: { color: "text-amber-300", pill: "bg-amber-500/15 text-amber-300", banner: "border-amber-500/30 bg-amber-500/10" },
  cyan: { color: "text-cyan-300", pill: "bg-cyan-500/15 text-cyan-300", banner: "" },
  red: { color: "text-rose-300", pill: "bg-rose-500/15 text-rose-300", banner: "border-rose-500/30 bg-rose-500/10" },
};

const legend = [
  ["#34d399", "Saldo akun"], ["#fbbf24", "Saldo + WD"], ["#22d3ee", "Median P50"], ["#a78bfa", "Rentang P10–P90"],
] as const;

export function GoalResults({ result, input, currency, factor, canExport }: {
  result: GoalResult; input: GoalInput; currency: GoalCurrency; factor: number; canExport: boolean;
}) {
  const money = (value: number) => currency === "IDR" ? fmtIDR(value * factor) : fmtUSD(value);
  const target = currency === "USD" ? fmtUSD(input.target, { exact: true }) : money(input.target);
  const shortMoney = (value: number) => (currency === "IDR" ? "Rp " : "$") + compact.format(value * factor);
  const pct = (value: number, decimals = 1) => `${fmtNum(value, decimals)}%`;
  const { main, reachedCount, ruinedCount, timePercentiles, chart } = result;
  const duration = (trades: number) => formatGoalDuration(trades, input);
  const tradeLabel = (trades: number) => `${fmtNum(trades, 0)} trade`;
  const status = {
    target: { icon: Trophy, tone: tones.green, title: main.trade === 0 ? `Target ${target} sudah tercapai sejak awal` : `Target ${target} tercapai pada trade #${fmtNum(main.trade, 0)}` },
    limit: { icon: Hourglass, tone: tones.amber, title: `Target belum tercapai dalam ${tradeLabel(input.maxTrades)}` },
    ruin: { icon: TriangleAlert, tone: tones.red, title: `Saldo turun ke ${pct(goalRuinFloor * 100, 0)} modal awal atau lebih rendah` },
  }[main.status];
  const { icon: StatusIcon } = status;
  const last = chart.at(-1)!;
  const maximum = Math.max(...chart.map(({ wealth, outer }) => Math.max(wealth, outer[1])));
  const showTarget = input.target <= maximum * 1.5;

  return <>
    <div className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4 ${status.tone.banner}`} role="status">
      <div className="flex min-w-0 items-center gap-3">
        <span className={`shrink-0 rounded-xl p-2.5 ${status.tone.pill}`}><StatusIcon className="size-5" aria-hidden /></span>
        <div className="min-w-0">
          <h2 className="text-sm font-bold break-words text-white">{status.title}</h2>
          <p className="mt-0.5 text-xs text-slate-300">Jalur utama · {duration(main.trade)} · Saldo akhir {money(main.balance)}</p>
        </div>
      </div>
      <div className="min-w-0 sm:text-right">
        <p className="text-[10px] tracking-wide text-slate-400 uppercase">Total kekayaan (saldo + WD)</p>
        <p className={`font-mono text-base font-bold break-all ${status.tone.color}`}>{money(main.balance + main.withdrawn)}</p>
      </div>
    </div>

    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 min-[1100px]:grid-cols-2 xl:grid-cols-4">
      <Metric title="Waktu ke target" value={main.status === "target" ? duration(main.trade) : "Belum tercapai"} icon={Clock} tone="green" detail={tradeLabel(main.trade)} />
      <Metric title="Total akumulasi WD" value={money(main.withdrawn)} icon={Wallet} tone="amber" detail={`${main.withdrawalCount}× penarikan`} />
      <Metric title="Peluang sukses" value={pct(100 * reachedCount / goalPathCount)} icon={Sparkles} tone="cyan"
        detail={`${reachedCount}/${goalPathCount} jalur · Ruin ${pct(100 * ruinedCount / goalPathCount)}`} />
      <Metric title="Max drawdown" value={`${main.maxDrawdown > 0 ? "−" : ""}${pct(main.maxDrawdown, 2)}`} icon={Activity} tone="red"
        detail={`${fmtNum(main.exits.TP, 0)} TP / ${fmtNum(main.exits.SL, 0)} SL / ${fmtNum(main.exits.BE, 0)} BE / ${fmtNum(main.exits["SL+"], 0)} SL+${main.trade > 0 ? ` · TP aktual ${pct(100 * main.exits.TP / main.trade)}` : ""}`} />
    </div>

    <section className={`${goalCard} grid grid-cols-1 gap-2.5 p-3 sm:grid-cols-3`} aria-label="Distribusi waktu ke target">
      {(["Optimis (P10)", "Median (P50)", "Konservatif (P90)"] as const).map((label, index) => {
        const trades = timePercentiles?.[index];
        return <div key={label} className="min-w-0 rounded-xl border border-[#1e2634] bg-[#090c10]/70 p-3">
          <p className="text-xs text-slate-400">{label}</p>
          <p className={`mt-1 font-mono text-sm font-semibold ${index === 1 ? "text-cyan-300" : "text-slate-100"}`}>
            {trades === undefined ? "Belum tercapai" : duration(trades)}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-400">{trades === undefined ? `Median saldo akhir ${money(last.median)}` : tradeLabel(trades)}</p>
        </div>;
      })}
      <p className="text-[11px] text-slate-400 sm:col-span-3">Persentil waktu dihitung dari jalur yang mencapai target.</p>
    </section>

    <section className={`${goalCard} min-w-0 p-4`} aria-labelledby="goal-chart-title">
      <h2 id="goal-chart-title" className="flex items-center gap-2 text-sm font-semibold text-white"><ChartArea className="size-4 text-emerald-400" aria-hidden /> Proyeksi ekuitas, akumulasi WD &amp; Monte Carlo</h2>
      <p className="mt-0.5 text-xs text-slate-400">Saldo ditahan di nilai terakhir setelah jalur mencapai target atau ruin.</p>
      <ul className="my-3 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-300">
        {legend.map(([color, label]) => <li className="inline-flex items-center gap-1.5" key={label}><span className="size-2 rounded-full" style={{ backgroundColor: color }} />{label}</li>)}
        {showTarget ? <li className="inline-flex items-center gap-1.5"><span className="w-3 border-t border-dashed border-slate-400" />Target</li> : <li>Target di atas skala grafik</li>}
      </ul>
      <div className="h-72 w-full min-w-0 sm:h-80">
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <ComposedChart data={chart} margin={{ top: 5, right: 10, bottom: 5, left: 0 }}>
            <CartesianGrid stroke="#1e2634" vertical={false} />
            <XAxis dataKey="trade" type="number" domain={[0, Math.max(1, last.trade)]} allowDecimals={false} tick={{ fill: "#94a3b8", fontSize: 11 }} tickLine={false}
              tickFormatter={(trade: number) => fmtNum(trade, 0)} />
            <YAxis width={currency === "IDR" ? 69 : 55} tick={{ fill: "#94a3b8", fontSize: 11 }} tickLine={false} axisLine={false}
              tickFormatter={shortMoney} domain={[0, (peak: number) => Math.max(peak, showTarget ? input.target : 0)]} />
            <Tooltip contentStyle={{ background: "#11161f", border: "1px solid #334155", borderRadius: 10, fontSize: 12 }}
              labelStyle={{ color: "#e2e8f0" }} labelFormatter={(trade) => Number(trade) ? `Trade #${fmtNum(Number(trade), 0)}` : "Saldo awal"}
              formatter={(value) => Array.isArray(value) ? value.map((amount) => money(Number(amount))).join(" – ") : money(Number(value))} />
            <Area dataKey="outer" name="P10–P90" fill="#a78bfa" fillOpacity={0.12} stroke="none" isAnimationActive={false} />
            <Area dataKey="inner" name="P25–P75" fill="#a78bfa" fillOpacity={0.18} stroke="none" isAnimationActive={false} />
            {showTarget ? <ReferenceLine y={input.target} stroke="#94a3b8" strokeDasharray="4 4" /> : null}
            <Line dataKey="median" name="Median P50" stroke="#22d3ee" strokeDasharray="5 3" dot={last.trade === 0} isAnimationActive={false} />
            <Line dataKey="wealth" name="Saldo + WD" stroke="#fbbf24" strokeDasharray="4 3" dot={last.trade === 0} isAnimationActive={false} />
            <Line dataKey="balance" name="Saldo akun" stroke="#34d399" strokeWidth={2} dot={last.trade === 0} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </section>

    <GoalHistory result={result} currency={currency} factor={factor} money={money} canExport={canExport}
      breakEven={input.breakEvenRate !== undefined} slPlus={input.slPlus !== undefined} />
  </>;
}

function Metric({ title, value, icon: Icon, tone, detail }: { title: string; value: string; icon: LucideIcon; tone: keyof typeof tones; detail: string }) {
  return <div className={`${goalCard} min-w-0 p-3 sm:p-4`}>
    <div className="flex items-center justify-between gap-1.5 text-xs font-medium text-slate-400">
      <span>{title}</span><span className={`shrink-0 rounded-lg p-1.5 ${tones[tone].pill}`}><Icon className="size-4" aria-hidden /></span>
    </div>
    <p className={`mt-2 font-mono text-base font-bold break-words ${tones[tone].color}`}>{value}</p>
    <p className="mt-2 border-t border-[#1e2634] pt-2 text-[11px] text-slate-400">{detail}</p>
  </div>;
}
