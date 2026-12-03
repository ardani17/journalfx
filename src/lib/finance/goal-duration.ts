import { fmtNum } from "@/lib/money";
import { goalCalendar, goalTradingDays, type GoalInput } from "./goal-compounding";

export function formatGoalDuration(trades: number, input: Pick<GoalInput, "tradesPerDay" | "market">) {
  const days = trades / input.tradesPerDay;
  const months = days / goalCalendar[input.market].month;
  return months >= 1 ? `${fmtNum(months, 1)} bln` : `${fmtNum(goalTradingDays(trades, input.tradesPerDay), 0)} hari trading`;
}
