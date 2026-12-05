import { expect, it, vi } from "vitest";
import DashboardPage from "@/app/(app)/dashboard/page";
import { D } from "@/lib/money";
import { refreshNotifications } from "@/server/services/reviews";
import { after } from "next/server";

vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), after: vi.fn() }));
vi.mock("@/server/auth", () => ({ requireUser: async () => ({ id: "dashboard-user" }) }));
vi.mock("@/server/services/projects", () => ({
  getDefaultProject: async () => ({ name: "QA", initialCapital: 200, targetAmount: 1000, milestones: [] }),
}));
vi.mock("@/server/services/ledger", () => ({
  checkMilestones: async () => undefined,
  computeBalance: async () => ({ balance: D(0), deposits: D(0), withdrawals: D(0) }),
  weeklySummary: async () => ({ realizedPnl: D(0) }),
  balanceSeries: async () => [],
}));
vi.mock("@/server/services/withdrawals", () => ({
  getRecommendation: async () => ({ latestFx: null, recommendation: { recommended: D(0) } }),
}));
vi.mock("@/server/services/finance", () => ({ budgetOverview: async () => null }));
vi.mock("@/server/db", () => ({ prisma: { debt: { findMany: async () => [] } } }));
vi.mock("@/server/services/reviews", () => ({ refreshNotifications: vi.fn() }));

it("renders the dashboard before refreshing notifications for the authenticated user", async () => {
  const pendingRefresh = Promise.withResolvers<void>();
  vi.mocked(refreshNotifications).mockReturnValue(pendingRefresh.promise);
  try {
    await expect(DashboardPage()).resolves.toBeTruthy();
    expect(refreshNotifications).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledOnce();
    const task = vi.mocked(after).mock.calls[0]![0] as () => Promise<void>;
    const completion = task();
    expect(refreshNotifications).toHaveBeenCalledWith("dashboard-user");
    pendingRefresh.resolve();
    await completion;
  } finally {
    pendingRefresh.resolve();
  }
});
