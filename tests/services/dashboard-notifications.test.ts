import { expect, it, vi } from "vitest";
import DashboardPage from "@/app/(app)/dashboard/page";
import { D } from "@/lib/money";
import { refreshNotifications } from "@/server/services/reviews";
import { checkMilestones } from "@/server/services/ledger";
import { headers } from "next/headers";
import { after } from "next/server";

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ "sec-fetch-site": "same-origin" })) }));
vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), after: vi.fn() }));
vi.mock("@/server/auth", () => ({ requireUser: async () => ({ id: "dashboard-user" }) }));
vi.mock("@/server/services/projects", () => ({
  getDefaultProject: async () => ({ name: "QA", initialCapital: 200, targetAmount: 1000, milestones: [] }),
}));
vi.mock("@/server/services/ledger", () => ({
  checkMilestones: vi.fn(async () => undefined),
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

it("refreshes in-app notifications before render and defers only Telegram delivery", async () => {
  const dispatch = vi.fn(async () => {});
  vi.mocked(refreshNotifications).mockImplementationOnce(async (_userId, schedule) => { await schedule?.(dispatch); });
  await expect(DashboardPage()).resolves.toBeTruthy();
  expect(checkMilestones).toHaveBeenCalledWith("dashboard-user");
  expect(refreshNotifications).toHaveBeenCalledWith("dashboard-user", after);
  expect(after).toHaveBeenCalledWith(dispatch);
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(["cross-site", "same-site", null])("renders requests with fetch site %s without dashboard side effects", async (site) => {
  vi.clearAllMocks();
  vi.mocked(headers).mockResolvedValueOnce(new Headers(site ? { "sec-fetch-site": site } : {}));
  await expect(DashboardPage()).resolves.toBeTruthy();
  expect(checkMilestones).not.toHaveBeenCalled();
  expect(after).not.toHaveBeenCalled();
});
