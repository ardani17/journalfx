import { fmtDateTimeID } from "@/lib/dates";
import { D, fmtUSD, type Decimal } from "@/lib/money";
import type { SimulateResult } from "./compounding";
import type { GoalResult } from "./goal-compounding";

export function labelGoalScenarios(
  newestFirst: readonly { id: string; target: number; firstAppliedAt: Date | null }[],
  timezone: string,
) {
  const labels = new Map<string, number>();
  return newestFirst.toReversed().map(({ id, target, firstAppliedAt }) => {
    const date = firstAppliedAt ? fmtDateTimeID(firstAppliedAt, timezone) : "Tanggal penerapan tidak tercatat";
    const label = `Target ${fmtUSD(target, { exact: true })} · ${date}`;
    const count = (labels.get(label) ?? 0) + 1;
    labels.set(label, count);
    return { id, name: count === 1 ? label : `${label} · #${count}` };
  }).reverse();
}

export function roadmapAmounts(
  target: Decimal,
  thresholds: readonly Decimal.Value[],
  above?: Decimal,
) {
  const amounts = thresholds.map(D).filter((amount) => amount.gt(0) && amount.lt(target) && (!above || amount.gt(above)));
  return [...new Map([...amounts, target].map((amount) => [amount.toString(), amount])).values()]
    .sort((left, right) => left.cmp(right));
}

export function projectedMilestones(
  amounts: Decimal[],
  initialCapital: Decimal,
  simulation: Pick<SimulateResult, "cycles">,
) {
  return amounts.map((amount) => ({
    amount,
    cycle: initialCapital.gte(amount)
      ? 0
      : simulation.cycles.find((cycle) => cycle.closing.gte(amount))?.cycle ?? null,
  }));
}

export function projectedGoalMilestones(
  amounts: Decimal[],
  initialCapital: number,
  { rows }: Pick<GoalResult, "rows">,
) {
  const ordered = amounts.map((amount) => ({ amount, trade: null as number | null }));
  const sorted = ordered.toSorted((left, right) => left.amount.cmp(right.amount));
  let index = 0;
  function record(balance: Decimal, trade: number) {
    while (index < sorted.length && balance.gte(sorted[index]!.amount)) sorted[index++]!.trade = trade;
  }
  record(D(initialCapital), 0);
  for (const row of rows) {
    if (index === sorted.length) break;
    record(D(row.balanceExact), row.trade);
  }
  return ordered;
}

export function ledgerMilestones(
  amounts: Decimal[],
  entries: { amount: Decimal.Value; occurredAt: Date }[],
) {
  let balance = D(0);
  let index = 0;
  const hits: { amount: Decimal; achievedAt: Date; balanceAtHit: Decimal }[] = [];
  const ordered = amounts.toSorted((left, right) => left.cmp(right));
  for (const entry of entries) {
    balance = balance.plus(D(entry.amount));
    while (index < ordered.length && balance.gte(ordered[index]!)) {
      hits.push({ amount: ordered[index]!, achievedAt: entry.occurredAt, balanceAtHit: balance });
      index++;
    }
  }
  return { balance, hits };
}
