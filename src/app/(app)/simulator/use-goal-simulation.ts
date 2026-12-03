"use client";

import { useEffect, useState } from "react";
import { simulateGoalCompounding, type GoalInput, type GoalPlan, type GoalResult } from "@/lib/finance/goal-compounding";

type Completed = { key: string; input: GoalInput; result?: GoalResult };

export function useGoalSimulation(input: GoalInput | null, seed: number) {
  const key = input ? JSON.stringify({ input, seed }) : null;
  const [completed, setCompleted] = useState<Completed | null>(null);
  const current = completed?.key === key ? completed : null;

  useEffect(() => {
    if (key === null) return;
    const requestKey = key;
    const request = JSON.parse(requestKey) as GoalPlan;
    let worker: Worker | undefined;
    let finished = false;

    function finish(result?: GoalResult) {
      if (finished) return;
      finished = true;
      worker?.terminate();
      setCompleted({ key: requestKey, input: request.input, result });
    }

    function runLocally() {
      if (finished) return;
      try {
        finish(simulateGoalCompounding(request.input, request.seed));
      } catch {
        finish();
      }
    }

    const timer = setTimeout(() => {
      try {
        worker = new Worker(new URL("./goal-compounding.worker.ts", import.meta.url));
        worker.onmessage = ({ data }: MessageEvent<{ result?: GoalResult }>) => finish(data.result);
        worker.onerror = runLocally;
        worker.postMessage(request);
      } catch {
        runLocally();
      }
    }, 150);

    return () => {
      finished = true;
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [key]);

  return { completed, current, isPending: key !== null && current === null };
}
