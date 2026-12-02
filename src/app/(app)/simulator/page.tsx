import { randomInt } from "node:crypto";
import { redirect } from "next/navigation";
import { requireUser } from "@/server/auth";
import { getJisdorQuote } from "@/server/services/jisdor";
import { getDefaultProject } from "@/server/services/projects";
import { PageShell } from "@/components/ui/page-header";
import { defaultGoalInput } from "@/lib/finance/goal-compounding";
import { GoalPanel } from "./goal-panel";

const title = "Simulasi Compounding";
export const metadata = { title };

export default async function SimulatorPage({ searchParams }: {
  searchParams: Promise<{ scenarioId?: string | string[]; mode?: string | string[] }>;
}) {
  const user = await requireUser();
  const { scenarioId, mode } = await searchParams;
  if (scenarioId !== undefined) redirect("/simulator#monte-carlo");
  if (mode !== undefined) redirect("/simulator");

  const [project, quote] = await Promise.all([
    getDefaultProject(user.id),
    getJisdorQuote(),
  ]);

  const initial = defaultGoalInput(project.initialCapital.toString(), project.targetAmount.toString());
  return (
    <PageShell>
      <GoalPanel initial={initial} initialSeed={randomInt(2 ** 32)} userId={user.id} quote={quote} title={title} />
    </PageShell>
  );
}
