import { describe, expect, it, vi } from "vitest";

const { getSessionUserMock } = vi.hoisted(() => ({
  getSessionUserMock: vi.fn(),
}));

vi.mock("@/server/auth", () => ({
  getSessionUser: getSessionUserMock,
}));

import LoginPage from "@/app/(auth)/login/page";

describe("LoginPage resilience when database is unreachable", () => {
  it("renders LoginForm with unavailable notice instead of crashing 500 when getSessionUser throws ECONNREFUSED", async () => {
    const dbErr = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5433"), { code: "ECONNREFUSED" });
    getSessionUserMock.mockRejectedValueOnce(dbErr);

    const element = await LoginPage({ searchParams: Promise.resolve({}) });
    expect(element).toBeTruthy();
    expect(element.props.initialError).toMatch(/database|tersedia|coba lagi/i);
  });
});
