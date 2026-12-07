import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRateLimitMessage,
  formatDurationHuman,
  getClientIp,
  RATE_LIMIT_CONFIG,
} from "@/lib/security/rate-limit";

const mockExecute = vi.fn();

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    execute: (...args: unknown[]) => mockExecute(...args),
  }),
}));

import { enforceRateLimit } from "@/lib/security/rate-limit";

describe("backend rate limiting & anti-bypass guards", () => {
  beforeEach(() => {
    mockExecute.mockReset();
  });

  it("prefers Vercel-managed edge IP headers before x-forwarded-for", () => {
    const req = new Request("https://example.com/api/chat", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.9",
        "x-forwarded-for": "198.51.100.2",
      },
    });
    expect(getClientIp(req)).toBe("203.0.113.9");

    const fallbackReq = new Request("https://example.com/api/chat", {
      headers: { "x-forwarded-for": "198.51.100.2, 10.0.0.1" },
    });
    expect(getClientIp(fallbackReq)).toBe("198.51.100.2");
  });

  it("formats generous, non-blank human-readable rate limit messages", () => {
    expect(formatDurationHuman(45)).toBe("45s");
    expect(formatDurationHuman(125)).toBe("2m 5s");

    const msgIp = buildRateLimitMessage({
      actionLabel: "patrol simulations",
      scope: "IP",
      limit: RATE_LIMIT_CONFIG.MISSION_START.ipLimit,
      retryAfterSeconds: 185,
    });
    expect(msgIp.length).toBeGreaterThan(20);
    expect(msgIp).toContain("3m 5s");
    expect(msgIp).toContain("18");

    const msgGlobal = buildRateLimitMessage({
      actionLabel: "Side Chat Q&A",
      scope: "GLOBAL",
      limit: RATE_LIMIT_CONFIG.CHAT.globalDailyLimit,
      retryAfterSeconds: 3600,
    });
    expect(msgGlobal).toContain("400/day");
    expect(msgGlobal).toContain("1h");
  });

  it("allows requests within both IP and global limits and returns 429 with Retry-After when exceeded", async () => {
    const futureDate = new Date(Date.now() + 120_000);
    mockExecute
      .mockResolvedValueOnce([{ count: 3, window_ends_at: futureDate }]) // IP check
      .mockResolvedValueOnce([{ count: 10, window_ends_at: futureDate }]); // Global check

    const req = new Request("https://example.com/api/missions/start", {
      headers: { "x-vercel-forwarded-for": "203.0.113.42" },
    });

    const okRes = await enforceRateLimit({
      req,
      namespace: "mission_start",
      actionLabel: "patrol simulations",
      ...RATE_LIMIT_CONFIG.MISSION_START,
    });
    expect(okRes.allowed).toBe(true);
    if (okRes.allowed) {
      expect(okRes.headers["X-RateLimit-Remaining"]).toBe("15");
    }

    // Exceed IP limit (19 > 18)
    mockExecute.mockResolvedValueOnce([{ count: 19, window_ends_at: futureDate }]);
    const blockedRes = await enforceRateLimit({
      req,
      namespace: "mission_start",
      actionLabel: "patrol simulations",
      ...RATE_LIMIT_CONFIG.MISSION_START,
    });
    expect(blockedRes.allowed).toBe(false);
    if (!blockedRes.allowed) {
      expect(blockedRes.response.status).toBe(429);
      expect(blockedRes.response.headers.get("Retry-After")).toBeTruthy();
      const body = (await blockedRes.response.json()) as {
        error: string;
        code: string;
      };
      expect(body.code).toBe("RATE_LIMIT_EXCEEDED");
      expect(body.error).toContain("Rate limit reached");
    }
  });
});
