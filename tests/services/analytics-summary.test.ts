import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/analytics/summary/route";
import { ApiError } from "@/lib/api";
import { D } from "@/lib/money";

const { getAccount, coreMetrics, byStrategy } = vi.hoisted(() => ({
  getAccount: vi.fn(), coreMetrics: vi.fn(), byStrategy: vi.fn(),
}));
vi.mock("@/server/auth", () => ({ requireUser: async () => ({ id: "user" }) }));
vi.mock("@/server/services/accounts", () => ({ getAccount }));
vi.mock("@/server/services/analytics", () => ({ coreMetrics, byStrategy }));

const request = (query = "") => GET(new Request(`https://journal.example/api/analytics/summary${query}`));

beforeEach(() => {
  vi.resetAllMocks();
  getAccount.mockResolvedValue({ id: "cent", currency: "USC" });
  coreMetrics.mockImplementation(async (_userId, { accountId }) => ({ netPnl: D(accountId ? 900 : 9) }));
  byStrategy.mockResolvedValue([{ netPnl: D(10) }]);
});

it("preserves payloads and describes the currency, account and date scope of each", async () => {
  for (const { query, filter, currency, netPnl } of [
    { query: "", filter: {}, currency: "USD", netPnl: "9" },
    {
      query: "?accountId=cent&from=2026-11-01&to=2026-11-02T07:00:00%2B07:00",
      filter: { accountId: "cent", from: new Date("2026-11-01"), to: new Date("2026-11-02") }, currency: "USC", netPnl: "900",
    },
  ]) {
    const response = await request(query);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ ok: true, data: {
      core: { netPnl }, strategies: [{ netPnl: "10" }],
      meta: {
        filtersApplyTo: "core",
        core: {
          currency, accountScope: filter.accountId ? "single_account" : "all_accounts", accountId: filter.accountId ?? null,
          dateRange: { from: filter.from?.toISOString() ?? null, toExclusive: filter.to?.toISOString() ?? null },
          netPnlSource: "ledger", netPnlDateField: "occurredAt", tradeStatsDateField: "exitAt", includesSeparateLedgerFees: true,
        },
        strategies: {
          currency: "USD", accountScope: "all_accounts", dateScope: "all_time",
          netPnlSource: "trade.realizedPnl", includesSeparateLedgerFees: false,
        },
      },
    } });
    expect(coreMetrics).toHaveBeenLastCalledWith("user", filter);
    expect(byStrategy).toHaveBeenLastCalledWith("user");
  }
  expect(getAccount).toHaveBeenCalledExactlyOnceWith("user", "cent");
});

it.each(["from=", "from=2026-02-30", "to=tomorrow", "to=0000-01-01", "from=2026-11-02&to=2026-11-01",
  "from=2026-11-01&to=2026-11-01T07:00:00%2B07:00",
  "from=0001-01-01T00:00:00%2B01:00", "to=9999-12-31T23:59:59-01:00",
])("rejects invalid or empty date ranges before queries: %s", async (bounds) => {
  expect((await request(`?accountId=cent&${bounds}`)).status).toBe(400);
  expect(getAccount).not.toHaveBeenCalled();
  expect(coreMetrics).not.toHaveBeenCalled();
  expect(byStrategy).not.toHaveBeenCalled();
});

it("rejects a missing or unowned account before computing any aggregate", async () => {
  getAccount.mockRejectedValue(new ApiError(404, "Akun tidak ditemukan"));
  expect((await request("?accountId=foreign")).status).toBe(404);
  expect(getAccount).toHaveBeenCalledWith("user", "foreign");
  expect(coreMetrics).not.toHaveBeenCalled();
  expect(byStrategy).not.toHaveBeenCalled();
});
