import { describe, expect, it } from "vitest";
import { describeProjection, simulate } from "@/lib/finance/compounding";
import { goalPresets, simulateGoalCompounding } from "@/lib/finance/goal-compounding";
import { formatGoalDuration } from "@/lib/finance/goal-duration";
import { labelGoalScenarios, ledgerMilestones, projectedGoalMilestones, projectedMilestones, roadmapAmounts } from "@/lib/finance/roadmap";
import { D } from "@/lib/money";

describe("roadmap", () => {
  it("keeps fractional targets distinguishable from whole-cent milestones", () => {
    const labels = labelGoalScenarios([
      { id: "fractional", target: 500.001, firstAppliedAt: null },
      { id: "whole", target: 500, firstAppliedAt: null },
    ], "Asia/Jakarta");
    expect(labels.map(({ name }) => name.split(" · ")[0])).toEqual(["Target $500,001", "Target $500,00"]);
  });

  it("agrees with the simulator for whole-day trade counts", () => {
    expect(formatGoalDuration(21, { market: "CRYPTO", tradesPerDay: 0.7 })).toBe("30 hari trading");
  });

  it("labels saved goals in the user's timezone and distinguishes identical labels", () => {
    const firstAppliedAt = new Date("2026-12-02T18:15:00Z");
    const target = 50_000;
    const labels = labelGoalScenarios([
      { id: "second", target, firstAppliedAt: new Date("2026-12-02T18:15:30Z") },
      { id: "first", target, firstAppliedAt },
      { id: "migrated", target, firstAppliedAt: null },
    ], "Asia/Jakarta");
    expect(labels).toEqual([
      { id: "second", name: "Target $50.000,00 · 3 Des 2026, 01.15 · #2" },
      { id: "first", name: "Target $50.000,00 · 3 Des 2026, 01.15" },
      { id: "migrated", name: "Target $50.000,00 · Tanggal penerapan tidak tercatat" },
    ]);
  });

  it("caps the nominal thresholds at the exact target and retains the target when already covered", () => {
    const thresholds = [200, 500, 1_000, 2_500];
    expect(roadmapAmounts(D("750.25"), thresholds, D(200)).map(String)).toEqual(["500", "750.25"]);
    expect(roadmapAmounts(D(100), thresholds, D(200)).map(String)).toEqual(["100"]);
  });

  it("uses the first simulated crossing, including cycle zero and unreachable milestones", () => {
    const result = simulate({
      initialCapital: 100, target: 150, returnPerCyclePct: 20, wdMode: "NONE",
      stressReturns: { 2: -10 }, deposits: { 1: 10 }, maxCycles: 2,
    });
    const milestones = projectedMilestones([D(100), D(130), D(150)], D(100), result);
    expect(milestones.map(({ cycle }) => cycle)).toEqual([0, 1, null]);
    expect(describeProjection(result, "MONTHLY")).toBe("Target belum tercapai dalam 2 bulan");
    expect(describeProjection({ reached: true, cyclesCount: 0 }, "MONTHLY")).toBe("Target sudah tercapai sejak awal");
  });

  it("estimates goal milestones from the first trade closing after withdrawal", () => {
    const result = simulateGoalCompounding({
      ...goalPresets[0].input,
      capital: 100, target: 130, maxTrades: 2, tradesPerDay: 1,
      risk: 20, rewardRisk: 1, winRate: 100, feeRate: 0,
      withdrawalSchedule: "DAILY", withdrawalRate: 50, withdrawalFloor: 0,
    }, 17);
    const milestones = projectedGoalMilestones([100, 110, 121, 125].map(D), 100, result);
    expect(milestones.map(({ trade }) => trade)).toEqual([0, 1, 2, null]);
  });

  it("records first ledger crossings even if the balance later drops", () => {
    const start = new Date("2025-01-01T05:00:00Z");
    const crossing = new Date("2025-01-02T05:00:00Z");
    const { balance, hits } = ledgerMilestones([D(500), D("550.25")], [
      { amount: 250, occurredAt: start },
      { amount: "300.25", occurredAt: crossing },
      { amount: -350, occurredAt: new Date("2025-01-03T05:00:00Z") },
    ]);
    expect(balance.toString()).toBe("200.25");
    expect(hits.map(({ amount, achievedAt, balanceAtHit }) => [String(amount), achievedAt, String(balanceAtHit)])).toEqual([
      ["500", crossing, "550.25"], ["550.25", crossing, "550.25"],
    ]);
  });
});
