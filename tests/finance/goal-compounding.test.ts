import { describe, expect, it } from "vitest";
import { formatGoalChance, goalExitChances, goalInitialExpectancy, goalPathCount, goalPlanSchema, goalPresets, goalSchema, simulateGoalCompounding, type GoalInput } from "@/lib/finance/goal-compounding";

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

  it("preserves legacy input and seed, with no protected exits when disabled", () => {
    const plan = { input: { ...base, winRate: 55 }, seed: 17 };
    expect(goalPlanSchema.parse(plan)).toEqual(plan);
    const run = simulateGoalCompounding(plan.input, plan.seed);
    expect(run.rows.map(({ exit, balanceExact }) => [exit, balanceExact])).toEqual([["SL", "80"], ["TP", "88"], ["TP", "105.6"]]);
    expect(run.main.exits).toEqual({ TP: 2, SL: 1, BE: 0, "SL+": 0 });
  });

  it("draws all four exits and uses their own payouts before fees and withdrawals", () => {
    const input = { ...base, winRate: 55, breakEvenRate: 20, slPlus: { rate: 10, r: 0.5 }, feeType: "FIXED" as const, feeAmount: 1, maxTrades: 11 };
    const run = simulateGoalCompounding(input, 17);
    expect(run.rows.map(({ exit }) => exit)).toEqual(["SL+", "TP", "TP", "TP", "TP", "SL", "TP", "TP", "TP", "SL+", "SL"]);
    expect(run.rows[0]).toMatchObject({ exit: "SL+", net: 9, balance: 109 });
    expect(run.main.exits).toEqual({ TP: 7, SL: 2, BE: 0, "SL+": 2 });
    const mixed = simulateGoalCompounding({ ...input, breakEvenRate: 30, slPlus: { rate: 10, r: 0.5 } }, 17);
    expect(mixed.rows[0]).toMatchObject({ exit: "BE", net: -1, balance: 99 });
    expect(mixed.main.exits.BE).toBe(2);
    expect(mixed.months[0]?.exits).toEqual(mixed.main.exits);
    const allInput = { ...input, winRate: 30, breakEvenRate: 30, maxTrades: 12 };
    const all = simulateGoalCompounding(allInput, 17);
    expect(Object.values(all.main.exits).every((count) => count > 0)).toBe(true);
    expect(all).toEqual(simulateGoalCompounding(allInput, 17));
    expect(goalInitialExpectancy(input)).toBeCloseTo(4.15);
  });

  it("allows each option independently, preserving fees, throttle and deterministic boundaries", () => {
    const input = { ...base, winRate: 0 };
    const be = simulateGoalCompounding({ ...input, breakEvenRate: 100, feeRate: 1 }, 17);
    expect(be.main.exits).toEqual({ TP: 0, SL: 0, BE: 3, "SL+": 0 });
    expect(be.rows[0]).toMatchObject({ net: -1, balance: 99 });
    expect(simulateGoalCompounding({ ...input, breakEvenRate: 100 }, 17).main.balance).toBe(100);
    const capped = simulateGoalCompounding({ ...input, breakEvenRate: 100, feeType: "FIXED", feeAmount: 150 }, 17);
    expect(capped.rows[0]).toMatchObject({ exit: "BE", fee: 150, feePaid: 100, net: -100, balance: 0 });
    expect(capped.months[0]).toMatchObject({ fees: 150, feesPaid: 100 });
    const plus = simulateGoalCompounding({ ...input, slPlus: { rate: 100, r: 0.5 }, feeType: "FIXED", feeAmount: 30 }, 17);
    expect(plus.rows.slice(0, 2)).toMatchObject([
      { exit: "SL+", risk: 20, fee: 30, net: -20, balance: 80 },
      { exit: "SL+", risk: 10, fee: 30, net: -26, balance: 54, throttled: true },
    ]);
    expect(simulateGoalCompounding({ ...base, breakEvenRate: 70, slPlus: { rate: 30, r: 0.5 } }, 17).main.exits.TP).toBe(3);
    expect(goalInitialExpectancy({ ...input, feeType: "FIXED", feeAmount: 200 })).toBe(-100);
  });

  it("validates protected exit probabilities and locked profit against the TP target", () => {
    const input = { ...base, winRate: 55, breakEvenRate: 60, slPlus: { rate: 40, r: 0.5 } };
    const chances = goalExitChances(input);
    expect(chances.SL).toBe(0);
    expect(chances.BE).toBeCloseTo(0.27);
    expect(chances["SL+"]).toBeCloseTo(0.18);
    expect(formatGoalChance(0)).toBe("0,00%");
    expect(formatGoalChance(0.99999)).toBe(">99,99%");
    expect(goalSchema.safeParse({ ...base, winRate: 0.00000001, breakEvenRate: 0 }).success).toBe(true);
    expect(goalSchema.safeParse({ ...base, winRate: 99.98, breakEvenRate: 0.0001 }).success).toBe(true);
    expect(goalSchema.safeParse({ ...input, breakEvenRate: 33.3333, slPlus: { rate: 66.6667, r: 0.5 } }).success).toBe(true);
    const saved = { input: { ...input, breakEvenRate: 20.12345 }, seed: 17 };
    expect(goalPlanSchema.parse(saved)).toEqual(saved);
    expect(goalSchema.safeParse({ ...input, winRate: 0, breakEvenRate: 99.99999999, slPlus: undefined }).success).toBe(false);
    expect(formatGoalChance(goalExitChances({ ...input, winRate: 99.999 }).BE)).toBe("<0,01%");
    const invalid = goalSchema.safeParse({ ...input, target: undefined, breakEvenRate: 70, slPlus: { rate: 40, r: 1 } });
    expect(invalid.error?.issues.map(({ path }) => path)).toEqual(expect.arrayContaining([["target"], ["exitRates"], ["slPlus", "r"]]));
    expect(simulateGoalCompounding(input, 17).main.exits.SL).toBe(0);
    for (const overrides of [
      { breakEvenRate: 60.1 }, { breakEvenRate: -1 }, { breakEvenRate: Infinity },
      { breakEvenRate: 100, slPlus: { rate: 1e-15, r: 0.5 } },
      { slPlus: { rate: 101, r: 0.5 } }, { slPlus: { rate: 0, r: 0 } }, { slPlus: { rate: 40, r: 1 } },
    ]) expect(goalSchema.safeParse({ ...input, ...overrides }).success).toBe(false);
    expect(simulateGoalCompounding({ ...base, winRate: 0, breakEvenRate: 0 }, 17).main.exits.SL).toBe(3);
  });

  it("keeps slower Monte Carlo paths in the chart after the example has stopped", () => {
    const input = { ...base, target: 115, maxTrades: 20, winRate: 55 };
    const run = simulateGoalCompounding(input, 17);
    expect(run.chart.at(-1)!.trade).toBeGreaterThan(run.main.trade);
    expect(run.chart.at(-1)!.balance).toBe(run.main.balance);
    expect(run).toEqual(simulateGoalCompounding(input, 17));
  });
});
