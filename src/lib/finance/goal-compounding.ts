import { z } from "zod";
import { D, Decimal, fmtNum } from "@/lib/money";
import { mulberry32 } from "./montecarlo";

export const goalPathCount = 150;
export const goalRuinFloor = 0.1;

export const goalFields = {
  capital: { label: "Modal awal", min: 0.01, max: 1e16 },
  target: { label: "Target saldo", min: 0.01, max: 1e16 },
  tradesPerDay: { label: "Trade per hari", min: 0.1, max: 100 },
  maxTrades: { label: "Maks. jumlah trade", min: 1, max: 10_000, integer: true },
  risk: { label: "Risiko per trade (%)", min: 0.1, max: 50 },
  rewardRisk: { label: "Rasio imbal hasil terhadap risiko", min: 0.1, max: 100 },
  winRate: { label: "Peluang TP (%)", min: 0, max: 100 },
  withdrawalRate: { label: "Porsi WD (% laba)", min: 0, max: 100 },
  withdrawalAmount: { label: "Nominal WD tetap", min: 0, max: 1e16 },
  withdrawalFloor: { label: "Saldo minimum untuk WD", min: 0, max: 1e16 },
  feeRate: { label: "Fee + slippage (% saldo)", min: 0, max: 100 },
  feeAmount: { label: "Biaya per trade", min: 0, max: 1e16 },
  throttleAt: { label: "Ambang drawdown (%)", min: 5, max: 80 },
} as const;

export type GoalField = keyof typeof goalFields;
type GoalNumbers = Record<GoalField, number>;
export const goalNumericKeys = Object.keys(goalFields) as GoalField[];
const rules = Object.fromEntries(goalNumericKeys.map((key) => {
  const field = goalFields[key];
  const rule = z.number().min(field.min).max(field.max);
  return [key, "integer" in field ? rule.int() : rule];
})) as Record<GoalField, z.ZodNumber>;

function remainingExitRate(be = 0, plus = 0) {
  return D(100).minus(Math.max(be, plus)).minus(Math.min(be, plus));
}

const exitRate = z.number().min(0).max(100);
const goalInputSchema = z.object({
  ...rules,
  market: z.enum(["FOREX", "CRYPTO"]),
  withdrawalSchedule: z.enum(["NONE", "DAILY", "WEEKLY", "MONTHLY"]),
  withdrawalType: z.enum(["PERCENT", "FIXED"]),
  feeType: z.enum(["PERCENT", "FIXED"]),
  throttle: z.boolean(),
  breakEvenRate: exitRate.optional(),
  slPlus: z.object({ rate: exitRate, r: z.number() }).optional(),
});

export const goalSchema = goalInputSchema.refine(({ breakEvenRate, slPlus }) => remainingExitRate(breakEvenRate, slPlus?.rate).gte(0), {
  path: ["exitRates"], message: "Jumlah peluang Break Even dan SL+ dari trade non-TP tidak boleh melebihi 100%.",
  when: ({ value }) => goalInputSchema.pick({ breakEvenRate: true }).extend({
    slPlus: z.object({ rate: exitRate }).optional(),
  }).safeParse(value).success,
}).refine(({ slPlus, rewardRisk }) => !slPlus || (slPlus.r > 0 && slPlus.r < rewardRisk), {
  path: ["slPlus", "r"], message: "Laba SL+ harus lebih dari 0R dan kurang dari target TP.",
  when: ({ value }) => goalInputSchema.pick({ rewardRisk: true }).extend({
    slPlus: z.object({ r: z.number() }).optional(),
  }).safeParse(value).success,
}).refine((input) => {
  if (!input.breakEvenRate && !input.slPlus?.rate) return true;
  const chances = goalExitChances(input);
  const { breakEvenAt, slPlusAt } = goalExitThresholds(chances);
  // The roll is k / 2^32. Count the integers in each half-open interval.
  const slots = (start: number, end: number) => Math.ceil(end * 2 ** 32) - Math.ceil(start * 2 ** 32);
  return chances.SL < 0 || chances.TP === 1 || (
    (!input.breakEvenRate || slots(chances.TP, breakEvenAt) > 0)
    && (!input.slPlus?.rate || slots(breakEvenAt, slPlusAt) > 0)
    && (chances.SL === 0 || slots(slPlusAt, 1) > 0)
  );
}, { path: ["exitRates"], message: "Peluang hasil terlalu kecil untuk diacak. Gunakan persentase yang lebih besar atau nol." });
export type GoalInput = z.infer<typeof goalInputSchema>;
export type GoalOptions = Omit<GoalInput, keyof GoalNumbers | "breakEvenRate" | "slPlus">;

export const goalPlanSchema = z.object({
  input: goalSchema,
  seed: z.int().min(0).max(0xffffffff),
});
export type GoalPlan = z.infer<typeof goalPlanSchema>;

const challenge: GoalInput = {
  capital: 200, target: 100_000, tradesPerDay: 3, maxTrades: 3000, risk: 2.5, rewardRisk: 2, winRate: 55,
  market: "FOREX", withdrawalSchedule: "MONTHLY", withdrawalType: "PERCENT", withdrawalRate: 25,
  withdrawalAmount: 0, withdrawalFloor: 1000, feeType: "PERCENT", feeRate: 0.06, feeAmount: 0,
  throttle: true, throttleAt: 15,
};

export const goalPresets = [
  { id: "challenge", label: "$200 → $100k (WD bulanan)", input: challenge },
  { id: "conservative", label: "Konservatif (risiko 1,5%, TP 62%)", input: {
    ...challenge, capital: 500, target: 50_000, tradesPerDay: 2, risk: 1.5, rewardRisk: 1.8, winRate: 62,
    withdrawalRate: 30, withdrawalFloor: 2000, feeRate: 0.05, throttleAt: 12,
  } },
  { id: "aggressive", label: "Agresif (risiko 3,5%, RR 1:2,5)", input: {
    ...challenge, tradesPerDay: 4, maxTrades: 2500, risk: 3.5, rewardRisk: 2.5, winRate: 48,
    withdrawalSchedule: "WEEKLY", withdrawalRate: 20, withdrawalFloor: 1500, feeRate: 0.08, throttleAt: 20,
  } },
] as const satisfies ReadonlyArray<{ id: string; label: string; input: GoalInput }>;

export function defaultGoalInput(capital: string, target: string): GoalInput {
  return {
    ...challenge,
    capital: rules.capital.safeParse(Number(capital)).data ?? challenge.capital,
    target: rules.target.safeParse(Number(target)).data ?? challenge.target,
  };
}

export const goalCalendar = {
  FOREX: { week: 5, month: 21.67 },
  CRYPTO: { week: 7, month: 30.44 },
} as const;

export function goalTradingDays(trades: number, tradesPerDay: number) {
  return Math.ceil(trades / tradesPerDay - 1e-9);
}

export type GoalExit = "TP" | "SL" | "BE" | "SL+";
const emptyExitCounts = () => ({ TP: 0, SL: 0, BE: 0, "SL+": 0 });

export function goalExitChances(input: GoalInput) {
  const TP = input.winRate / 100;
  const remaining = 1 - TP;
  const beRate = input.breakEvenRate ?? 0;
  const plusRate = input.slPlus?.rate ?? 0;
  return { TP, BE: remaining * (beRate / 100), "SL+": remaining * (plusRate / 100), SL: remaining * (remainingExitRate(beRate, plusRate).toNumber() / 100) };
}

function goalExitThresholds(chances: ReturnType<typeof goalExitChances>) {
  const breakEvenAt = chances.SL === 0 && chances["SL+"] === 0 ? 1 : chances.TP + chances.BE;
  const slPlusAt = chances.SL === 0 ? 1 : breakEvenAt + chances["SL+"];
  return { breakEvenAt, slPlusAt };
}

export function formatGoalChance(chance: number) {
  const percent = 100 * chance;
  if (chance > 0 && percent < 0.005) return "<0,01%";
  if (chance < 1 && percent >= 99.995) return ">99,99%";
  return `${fmtNum(percent, 2)}%`;
}

function exitMultiples(input: GoalInput) {
  return { TP: input.rewardRisk, SL: -1, BE: 0, "SL+": input.slPlus?.r ?? 0 };
}

export function goalInitialExpectancy(input: GoalInput, chances = goalExitChances(input)) {
  const fee = input.feeType === "PERCENT" ? input.feeRate : input.feeAmount / input.capital * 100;
  const multiples = exitMultiples(input);
  return (Object.keys(chances) as GoalExit[]).reduce((sum, exit) =>
    sum + chances[exit] * Math.max(-100, input.risk * multiples[exit] - fee), 0);
}

export interface GoalTrade {
  trade: number;
  day: number;
  month: number;
  exit: GoalExit;
  risk: number;
  throttled: boolean;
  fee: number;
  feePaid: number;
  net: number;
  withdrawal: number;
  withdrawn: number;
  balance: number;
  balanceExact: string;
  drawdown: number;
}

export interface GoalMonth {
  month: number;
  trades: number;
  exits: ReturnType<typeof emptyExitCounts>;
  net: number;
  fees: number;
  feesPaid: number;
  withdrawal: number;
  withdrawn: number;
  balance: number;
}

function runPath(input: GoalInput, seed: number, sample?: GoalTrade[]) {
  const random = mulberry32(seed);
  const calendar = goalCalendar[input.market];
  const dayTrades = input.tradesPerDay;
  const monthTrades = dayTrades * calendar.month;
  const periodTrades = { NONE: Infinity, DAILY: dayTrades, WEEKLY: dayTrades * calendar.week, MONTHLY: monthTrades }[input.withdrawalSchedule];
  const balances = new Float64Array(input.maxTrades + 1);
  const zero = D(0);
  const target = D(input.target);
  const ruinFloor = D(input.capital).times(goalRuinFloor);
  const riskFraction = D(input.risk).div(100);
  const multiples = exitMultiples(input);
  const factors = { TP: riskFraction.times(multiples.TP), SL: riskFraction.negated(), BE: zero, "SL+": riskFraction.times(multiples["SL+"]) };
  const chances = goalExitChances(input);
  const { breakEvenAt, slPlusAt } = goalExitThresholds(chances);
  const feeFraction = D(input.feeRate).div(100);
  const fixedFee = D(input.feeAmount);
  const withdrawalFraction = D(input.withdrawalRate).div(100);
  const fixedWithdrawal = D(input.withdrawalAmount);
  const withdrawalFloor = D(input.withdrawalFloor);
  let balance = D(input.capital);
  let periodOpening = balance;
  let withdrawn = zero;
  let withdrawalCount = 0;
  const exits = emptyExitCounts();
  let ratioToPeak = 1;
  let maxDrawdown = 0;
  let trade = 0;
  let status: "target" | "ruin" | "limit" = balance.gte(target) ? "target" : "limit";
  balances[0] = input.capital;

  while (trade < input.maxTrades && status === "limit") {
    trade++;
    const opening = balance;
    const throttled = input.throttle && (1 - ratioToPeak) * 100 >= input.throttleAt - 1e-9;
    const risk = input.risk * (throttled ? 0.5 : 1);
    const roll = random();
    // ponytail: sample the exit only; price-path data would be needed to model when the stop moves.
    const exit = roll < chances.TP ? "TP" : roll < breakEvenAt ? "BE" : roll < slPlusAt ? "SL+" : "SL";
    const gross = opening.times(factors[exit]);
    const adjustedGross = throttled ? gross.times(0.5) : gross;
    const fee = input.feeType === "PERCENT" ? opening.times(feeFraction) : fixedFee;
    const net = Decimal.max(opening.negated(), adjustedGross.minus(fee));
    balance = opening.plus(net);
    exits[exit]++;

    // Compound returns before withdrawals so cash outflows cannot trigger throttling.
    ratioToPeak = Math.min(1, ratioToPeak * (balance.toNumber() / opening.toNumber()));
    const drawdown = (1 - ratioToPeak) * 100;
    maxDrawdown = Math.max(maxDrawdown, drawdown);

    let withdrawal = zero;
    const period = Math.ceil(trade / periodTrades - 1e-9);
    if (input.withdrawalSchedule !== "NONE" && trade === Math.floor(period * periodTrades + 1e-9)) {
      const profit = Decimal.max(zero, balance.minus(periodOpening));
      const desired = input.withdrawalType === "PERCENT" ? profit.times(withdrawalFraction) : Decimal.min(profit, fixedWithdrawal);
      withdrawal = Decimal.min(desired, Decimal.max(zero, balance.minus(withdrawalFloor)));
      balance = balance.minus(withdrawal);
      withdrawn = withdrawn.plus(withdrawal);
      withdrawalCount += Number(withdrawal.gt(zero));
      periodOpening = balance;
    }

    const closingBalance = balance.toNumber();
    balances[trade] = closingBalance;
    if (sample) sample.push({
      trade, day: goalTradingDays(trade, dayTrades), month: Math.ceil(trade / monthTrades - 1e-9),
      exit, risk, throttled, fee: fee.toNumber(), feePaid: Decimal.min(fee, opening.plus(adjustedGross)).toNumber(),
      net: net.toNumber(), withdrawal: withdrawal.toNumber(),
      withdrawn: withdrawn.toNumber(), balance: closingBalance, balanceExact: balance.toString(), drawdown,
    });
    if (balance.gte(target)) status = "target";
    else if (balance.lte(ruinFloor)) status = "ruin";
  }

  return { status, trade, balance: balance.toNumber(), withdrawn: withdrawn.toNumber(), withdrawalCount, exits, maxDrawdown, balances };
}

function percentile(sorted: Float64Array | number[], fraction: number) {
  const index = (sorted.length - 1) * fraction;
  const floor = Math.floor(index);
  return sorted[floor]! + (sorted[Math.ceil(index)]! - sorted[floor]!) * (index - floor);
}

function monthlySummary(rows: GoalTrade[]) {
  const months = new Map<number, GoalMonth>();
  for (const row of rows) {
    const month = months.get(row.month) ?? {
      month: row.month, trades: 0, exits: emptyExitCounts(), net: 0, fees: 0, feesPaid: 0, withdrawal: 0, withdrawn: 0, balance: 0,
    };
    month.trades++;
    month.exits[row.exit]++;
    month.net += row.net;
    month.fees += row.fee;
    month.feesPaid += row.feePaid;
    month.withdrawal += row.withdrawal;
    month.withdrawn = row.withdrawn;
    month.balance = row.balance;
    months.set(row.month, month);
  }
  return [...months.values()];
}

export function simulateGoalCompounding(raw: GoalInput, seed: number) {
  const input = goalSchema.parse(raw);
  const rows: GoalTrade[] = [];
  const mainPath = runPath(input, seed, rows);
  const { balances: sample, ...main } = mainPath;
  const deterministic = input.winRate === 100 || (input.winRate === 0 && (
    input.breakEvenRate === 100 || input.slPlus?.rate === 100 || (!input.breakEvenRate && !input.slPlus?.rate)
  ));
  const paths = Array.from({ length: goalPathCount }, (_, index) => deterministic ? mainPath : runPath(input, seed + index + 1));
  const successfulTrades = paths.filter(({ status }) => status === "target").map(({ trade }) => trade).sort((a, b) => a - b);
  const ruinedCount = paths.filter(({ status }) => status === "ruin").length;
  const lastTrade = Math.max(main.trade, ...paths.map(({ trade }) => trade));
  const stride = Math.max(1, Math.ceil(lastTrade / 350));
  const checkpoints = new Set([0, main.trade, lastTrade]);
  for (let trade = stride; trade < lastTrade; trade += stride) checkpoints.add(trade);
  const values = new Float64Array(goalPathCount);
  const chart = [...checkpoints].sort((a, b) => a - b).map((trade) => {
    paths.forEach((path, index) => { values[index] = path.balances[Math.min(trade, path.trade)]!; });
    values.sort();
    const sampleTrade = Math.min(trade, main.trade);
    const balance = sample[sampleTrade]!;
    return {
      trade, balance, wealth: balance + (rows[sampleTrade - 1]?.withdrawn ?? 0),
      outer: [percentile(values, 0.10), percentile(values, 0.90)] as [number, number],
      inner: [percentile(values, 0.25), percentile(values, 0.75)] as [number, number],
      median: percentile(values, 0.50),
    };
  });

  return {
    main, rows, months: monthlySummary(rows), chart, reachedCount: successfulTrades.length, ruinedCount,
    timePercentiles: successfulTrades.length === 0 ? null : [0.1, 0.5, 0.9].map((fraction) => Math.round(percentile(successfulTrades, fraction))),
  };
}

export type GoalResult = ReturnType<typeof simulateGoalCompounding>;
