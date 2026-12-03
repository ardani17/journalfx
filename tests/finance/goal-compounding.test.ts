import { describe, expect, it } from "vitest";
import { goalPathCount, goalPresets, simulateGoalCompounding, type GoalInput } from "@/lib/finance/goal-compounding";

const base: GoalInput = {
  ...goalPresets[0].input, capital: 100, target: 1_000_000, maxTrades: 3, tradesPerDay: 1,
  risk: 20, rewardRisk: 1, winRate: 100, feeRate: 0, withdrawalSchedule: "NONE", throttleAt: 15,
};

describe("goal-seeking compounding", () => {
  it("recognizes a closing balance exactly equal to a decimal target", () => {
    const input = { ...base, capital: 0.30, target: 0.33, risk: 10, maxTrades: 1 };
    const run = simulateGoalCompounding(input, 17);
    expect(run.main).toMatchObject({ status: "target", trade: 1, balance: 0.33 });
    expect(run.reachedCount).toBe(goalPathCount);
  });

  it("ends on the first closing balance at the target and allows a target reached at trade zero", () => {
    const run = simulateGoalCompounding({ ...base, target: 140 }, 17);
    expect(run.main).toMatchObject({ status: "target", trade: 2, balance: 144 });
    expect(run.reachedCount).toBe(goalPathCount);
    expect(run.timePercentiles).toEqual([2, 2, 2]);
    const zero = simulateGoalCompounding({ ...base, target: 100 }, 17);
    expect(zero.main).toMatchObject({ status: "target", trade: 0, balance: 100 });
    expect(zero.rows).toHaveLength(0);
    expect(zero.chart).toEqual([{ trade: 0, balance: 100, wealth: 100, outer: [100, 100], inner: [100, 100], median: 100 }]);
  });

  it("caps withdrawal at the balance floor without counting withdrawals as drawdown", () => {
    const run = simulateGoalCompounding({
      ...base, withdrawalSchedule: "DAILY", withdrawalRate: 100, withdrawalFloor: 110, feeRate: 1,
    }, 17);
    expect(run.rows[0]).toMatchObject({ fee: 1, net: 19, balance: 110, withdrawal: 9 });
    expect(run.rows[1]).toMatchObject({ risk: 20, throttled: false, balance: 110, drawdown: 0 });
    expect(run.rows[1]!.withdrawal).toBeCloseTo(20.9);
    expect(run.main.maxDrawdown).toBe(0);
    expect(run.chart.at(-1)!.wealth).toBeCloseTo(run.main.balance + run.main.withdrawn);
  });

  it("closes loss-making accounts and halves risk after a trading drawdown", () => {
    const loss = simulateGoalCompounding({ ...base, winRate: 0 }, 17);
    expect(loss.rows.map((row) => row.risk)).toEqual([20, 10, 10]);
    expect(loss.main.maxDrawdown).toBeCloseTo(35.2);
    const ruined = simulateGoalCompounding({ ...base, winRate: 0, feeType: "FIXED", feeAmount: 200 }, 17);
    expect(ruined.main).toMatchObject({ status: "ruin", trade: 1, balance: 0 });
    expect(ruined.rows[0]!.net).toBe(-100);
    expect(ruined.ruinedCount).toBe(goalPathCount);
  });

  it("assigns a monthly withdrawal to the last trade in the month and uses the market calendar", () => {
    const monthly = {
      ...base, maxTrades: 95, tradesPerDay: 3, risk: 1, withdrawalSchedule: "MONTHLY" as const,
      withdrawalType: "FIXED" as const, withdrawalAmount: 5, withdrawalFloor: 0,
    };
    const forex = simulateGoalCompounding(monthly, 17);
    const crypto = simulateGoalCompounding({ ...monthly, market: "CRYPTO" }, 17);
    expect(forex.rows.filter(({ withdrawal }) => withdrawal > 0).map(({ trade }) => trade)).toEqual([65]);
    expect(crypto.rows.filter(({ withdrawal }) => withdrawal > 0).map(({ trade }) => trade)).toEqual([91]);
    expect(forex.months[0]).toMatchObject({ month: 1, trades: 65, withdrawal: 5 });
    expect(crypto.months[0]).toMatchObject({ month: 1, trades: 91, withdrawal: 5 });
  });

  it("keeps slower Monte Carlo paths in the chart after the example has stopped", () => {
    const input = { ...base, target: 115, maxTrades: 20, winRate: 55 };
    const run = simulateGoalCompounding(input, 17);
    expect(run.chart.at(-1)!.trade).toBeGreaterThan(run.main.trade);
    expect(run.chart.at(-1)!.balance).toBe(run.main.balance);
    expect(run).toEqual(simulateGoalCompounding(input, 17));
  });
});
