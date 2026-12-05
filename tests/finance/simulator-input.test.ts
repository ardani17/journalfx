import { expect, it } from "vitest";
import { formatTarget, parseSimulationNumber } from "@/app/(app)/simulator/simulator-input";
import { runSimulationSchema } from "@/lib/validation/planning";
import { parseIdrInput } from "@/lib/number-input";
import { fmtIDRExact } from "@/lib/money";
import { categoryUpdateSchema, debtTermsSchema, financialTxSchema } from "@/lib/validation/finance";

it("preserves rupiah cents from entry through API validation and display", () => {
  expect(parseIdrInput("125.50")).toBe("125.50");
  expect(parseIdrInput("1.250,50")).toBe("1250.50");
  expect(parseIdrInput("1250000")).toBe("1250000");
  expect(parseIdrInput("1.0000")).toBeNull();
  const amount = parseIdrInput("80.000.000.000.000,01");
  expect(financialTxSchema.parse({ kind: "EXPENSE", amount }).amount).toBe("80000000000000.01");
  expect(fmtIDRExact(amount)).toBe("Rp80.000.000.000.000,01");
  expect(fmtIDRExact("-125.50")).toBe("−Rp125,50");
  for (const plannedAmount of [null, "", " ", true, "90071992547409.92"]) {
    expect(categoryUpdateSchema.safeParse({ id: "category", name: "Test", plannedAmount }).success).toBe(false);
  }
  expect(categoryUpdateSchema.parse({ id: "category", name: "Test", plannedAmount: 0 }).plannedAmount).toBe("0");
  const terms = { repaymentMode: "recurring", installmentFreq: "monthly", interestRate: null };
  expect(debtTermsSchema.safeParse({ ...terms, dueDay: true }).success).toBe(false);
  expect(debtTermsSchema.parse({ ...terms, dueDay: null }).dueDay).toBeNull();
});

it("formats and recovers Indonesian targets without interpreting blanks as zero", () => {
  expect(formatTarget(1_000_000)).toBe("1.000.000");
  expect(formatTarget(1_250.75)).toBe("1.250,75");
  expect(parseSimulationNumber("1.250,75", true)).toBe(1_250.75);
  expect(parseSimulationNumber("1.250", true)).toBe(1_250);
  expect(parseSimulationNumber("1.25", true)).toBe(1.25);
  expect(parseSimulationNumber("-0,5")).toBe(-0.5);
  expect(parseSimulationNumber("0")).toBe(0);
  expect(parseSimulationNumber("")).toBeUndefined();
  expect(parseSimulationNumber("1.2.3", true)).toBeUndefined();
});

it("validates required numeric inputs and preserves explicit zero costs and return", () => {
  const base = { initialCapital: 200, targetAmount: 1_000_000 };
  expect(runSimulationSchema.safeParse({ ...base, returnPerCycle: "" }).success).toBe(false);
  expect(runSimulationSchema.safeParse({ ...base, returnPerCycle: 0, costPerCycle: null }).success).toBe(false);
  expect(runSimulationSchema.parse({ ...base, returnPerCycle: 0, costPerCycle: 0 }))
    .toMatchObject({ returnPerCycle: 0, costPerCycle: 0 });
});
