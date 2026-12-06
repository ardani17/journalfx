"use client";

import { createContext, useContext, type ReactNode } from "react";
import { formatGoalChance, goalExitChances, goalPathCount, type GoalInput, type GoalPlan, type GoalResult } from "@/lib/finance/goal-compounding";
import { formatGoalDuration } from "@/lib/finance/goal-duration";
import { projectedGoalMilestones } from "@/lib/finance/roadmap";
import { D, fmtNum, fmtUSD } from "@/lib/money";
import { formatLocalizedNumber } from "@/lib/number-input";
import { useGoalSimulation } from "../simulator/use-goal-simulation";

const GoalProjection = createContext<{
  input: GoalInput;
  result: GoalResult | undefined;
  tradesByAmount: Map<string, number | null>;
  isPending: boolean;
} | null>(null);

export function GoalRoadmapProjection({ goal, amounts, children }: {
  goal: GoalPlan;
  amounts: string[];
  children: ReactNode;
}) {
  const { current, isPending } = useGoalSimulation(goal.input, goal.seed);
  const result = current?.result;
  const estimates = result ? projectedGoalMilestones(amounts.map(D), goal.input.capital, result) : [];
  const tradesByAmount = new Map(estimates.map(({ amount, trade }) => [amount.toString(), trade]));
  return (
    <GoalProjection.Provider value={{ input: goal.input, result, tradesByAmount, isPending }}>
      {children}
    </GoalProjection.Provider>
  );
}

function estimate(trades: number, input: GoalInput) {
  return trades === 0 ? "Sejak awal" : `${fmtNum(trades, 0)} trade · ${formatGoalDuration(trades, input)}`;
}

export function GoalMilestoneEstimate({ amount }: { amount: string }) {
  const projection = useContext(GoalProjection);
  if (!projection?.result) return projection?.isPending ? "Menghitung…" : "—";
  const trade = projection.tradesByAmount.get(amount);
  return trade == null ? "Belum tercapai di jalur utama" : estimate(trade, projection.input);
}

export function GoalProjectionFacts() {
  const projection = useContext(GoalProjection);
  if (!projection) return null;
  const { result, input, isPending } = projection;
  const pct = (count: number) => `${fmtNum(100 * count / goalPathCount, 1)}%`;
  const medianTrades = result?.timePercentiles?.[1];
  const chances = goalExitChances(input);
  const rows = [
    ["Modal Awal", fmtUSD(input.capital, { exact: true })],
    ["Target Akhir", fmtUSD(input.target, { exact: true })],
    ["Risiko per trade", `${fmtNum(input.risk)}%`],
    ["Peluang TP", formatGoalChance(chances.TP)],
    ["Rasio risiko terhadap imbal hasil", `1:${formatLocalizedNumber(input.rewardRisk)}`],
  ];
  if (input.breakEvenRate !== undefined) rows.push(["Break Even", `${formatGoalChance(chances.BE)} dari semua trade`]);
  if (input.slPlus) rows.push(["SL+", `${formatGoalChance(chances["SL+"])} dari semua trade · +${formatLocalizedNumber(input.slPlus.r)}R`]);
  if (result) rows.push(
    ["Peluang sukses", `${pct(result.reachedCount)} · ${result.reachedCount}/${goalPathCount} jalur`],
    ["Risiko ruin", pct(result.ruinedCount)],
    ["Median waktu jalur sukses", medianTrades === undefined ? "Belum tercapai" : estimate(medianTrades, input)],
  );
  return (
    <dl className="space-y-2 text-xs">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-3 border-b border-line-soft py-1.5">
          <dt className="text-faint">{label}</dt>
          <dd className="tnum min-w-0 break-words text-right font-semibold text-ink">{value}</dd>
        </div>
      ))}
      {!result && (
        <div className="flex justify-between gap-3 pt-2">
          <dt className="text-faint">Proyeksi Monte Carlo</dt>
          {isPending
            ? <dd className="text-muted" role="status">Menghitung…</dd>
            : <dd className="text-loss" role="alert">Gagal dihitung</dd>}
        </div>
      )}
    </dl>
  );
}
