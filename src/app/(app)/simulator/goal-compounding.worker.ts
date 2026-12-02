import { simulateGoalCompounding, type GoalInput } from "@/lib/finance/goal-compounding";

self.onmessage = ({ data }: MessageEvent<{ input: GoalInput; seed: number }>) => {
  try {
    self.postMessage({ result: simulateGoalCompounding(data.input, data.seed) });
  } catch {
    self.postMessage({ error: true });
  }
};
