import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";

export const RATE_LIMIT_CONFIG = {
  MISSION_START: {
    ipLimit: 18, // 6 full cycles of (Ford 2 clips + Loitering 1 clip) per 30m per IP
    ipWindowSec: 30 * 60,
    globalDailyLimit: 150,
    dailyWindowSec: 24 * 60 * 60,
  },
  ANALYZE_FRAME: {
    maxFramesPerMission: 25,
    maxBase64Length: 750_000, // ~550KB binary JPEG ceiling
    ipLimit: 220, // ~10 full multi-clip runs per 30m per IP
    ipWindowSec: 30 * 60,
    globalDailyLimit: 1800,
    dailyWindowSec: 24 * 60 * 60,
  },
  MISSION_COMPLETE: {
    ipLimit: 25,
    ipWindowSec: 30 * 60,
    globalDailyLimit: 200,
    dailyWindowSec: 24 * 60 * 60,
  },
  SAM_ZOOM: {
    ipLimit: 40, // generous: a full demo uses ~5; each call is one SAM 3.1 clip (~$0.04)
    ipWindowSec: 15 * 60,
    globalDailyLimit: 600,
    dailyWindowSec: 24 * 60 * 60,
  },
  CHAT: {
    maxMessages: 24,
    maxPromptChars: 2000,
    ipLimit: 35, // Generous for multiple simultaneous reviewers on one office IP
    ipWindowSec: 15 * 60,
    globalDailyLimit: 400,
    dailyWindowSec: 24 * 60 * 60,
  },
} as const;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtIso: string;
  scope: "IP" | "GLOBAL";
  message: string;
}

/**
 * Extracts client IP preferring Vercel-managed edge headers so clients cannot spoof arbitrary IPs.
 */
export function getClientIp(req: Request): string {
  const vercelIp = req.headers.get("x-vercel-forwarded-for")?.trim();
  if (vercelIp) {
    return vercelIp.split(",")[0].trim();
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) {
    return realIp;
  }
  const forwarded = req.headers.get("x-forwarded-for")?.trim();
  if (forwarded) {
    return forwarded.split(",")[0].trim();
  }
  return "local-client";
}

export function formatDurationHuman(seconds: number): string {
  const safe = Math.max(1, Math.ceil(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const remSec = safe % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

export function buildRateLimitMessage(params: {
  actionLabel: string;
  scope: "IP" | "GLOBAL";
  limit: number;
  retryAfterSeconds: number;
}): string {
  const waitStr = formatDurationHuman(params.retryAfterSeconds);
  if (params.scope === "GLOBAL") {
    return `Daily shared Bedrock safety quota reached for ${params.actionLabel} (${params.limit}/day). Try again in ${waitStr}. You can still browse and search all already-indexed frames.`;
  }
  return `Rate limit reached for ${params.actionLabel} (${params.limit} requests allowed per window). Please wait ${waitStr} before retrying—direct frame search and existing logs remain available.`;
}

/**
 * Atomically increments a Postgres-backed rate limit bucket across all Vercel instances.
 */
export async function consumeRateLimitBucket(params: {
  bucketKey: string;
  limit: number;
  windowSeconds: number;
  scope: "IP" | "GLOBAL";
  actionLabel: string;
}): Promise<RateLimitResult> {
  const db = getDb();
  const cap = params.limit + 1;

  const rows = (await db.execute(sql`
    INSERT INTO rate_limits (bucket_key, count, window_ends_at, updated_at)
    VALUES (
      ${params.bucketKey},
      1,
      NOW() + make_interval(secs => ${params.windowSeconds}),
      NOW()
    )
    ON CONFLICT (bucket_key) DO UPDATE SET
      count = CASE
        WHEN rate_limits.window_ends_at <= NOW() THEN 1
        ELSE LEAST(rate_limits.count + 1, ${cap})
      END,
      window_ends_at = CASE
        WHEN rate_limits.window_ends_at <= NOW()
          THEN NOW() + make_interval(secs => ${params.windowSeconds})
        ELSE rate_limits.window_ends_at
      END,
      updated_at = NOW()
    RETURNING count, window_ends_at
  `)) as unknown as Array<{ count: number; window_ends_at: Date | string }>;

  const row = rows[0];
  const currentCount = Number(row?.count ?? 1);
  const windowEnd = new Date(row?.window_ends_at ?? Date.now() + params.windowSeconds * 1000);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((windowEnd.getTime() - Date.now()) / 1000),
  );
  const allowed = currentCount <= params.limit;
  const remaining = Math.max(0, params.limit - currentCount);

  return {
    allowed,
    limit: params.limit,
    remaining,
    retryAfterSeconds,
    resetAtIso: windowEnd.toISOString(),
    scope: params.scope,
    message: allowed
      ? "OK"
      : buildRateLimitMessage({
          actionLabel: params.actionLabel,
          scope: params.scope,
          limit: params.limit,
          retryAfterSeconds,
        }),
  };
}

/**
 * Checks per-IP limit first, then global daily safety cap.
 * Returns a ready 429 NextResponse when blocked, or standard rate-limit headers when allowed.
 */
export async function enforceRateLimit(params: {
  req: Request;
  namespace: string;
  actionLabel: string;
  ipLimit: number;
  ipWindowSec: number;
  globalDailyLimit: number;
  dailyWindowSec: number;
}): Promise<
  | { allowed: true; headers: Record<string, string> }
  | { allowed: false; result: RateLimitResult; response: NextResponse }
> {
  const ip = getClientIp(params.req);

  const ipRes = await consumeRateLimitBucket({
    bucketKey: `ip:${params.namespace}:${ip}`,
    limit: params.ipLimit,
    windowSeconds: params.ipWindowSec,
    scope: "IP",
    actionLabel: params.actionLabel,
  });

  if (!ipRes.allowed) {
    return {
      allowed: false,
      result: ipRes,
      response: NextResponse.json(
        {
          error: ipRes.message,
          code: "RATE_LIMIT_EXCEEDED",
          scope: ipRes.scope,
          limit: ipRes.limit,
          remaining: 0,
          retryAfterSeconds: ipRes.retryAfterSeconds,
          resetAtIso: ipRes.resetAtIso,
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(ipRes.retryAfterSeconds),
            "X-RateLimit-Limit": String(ipRes.limit),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": ipRes.resetAtIso,
          },
        },
      ),
    };
  }

  const globalRes = await consumeRateLimitBucket({
    bucketKey: `global:${params.namespace}`,
    limit: params.globalDailyLimit,
    windowSeconds: params.dailyWindowSec,
    scope: "GLOBAL",
    actionLabel: params.actionLabel,
  });

  if (!globalRes.allowed) {
    return {
      allowed: false,
      result: globalRes,
      response: NextResponse.json(
        {
          error: globalRes.message,
          code: "RATE_LIMIT_EXCEEDED",
          scope: globalRes.scope,
          limit: globalRes.limit,
          remaining: 0,
          retryAfterSeconds: globalRes.retryAfterSeconds,
          resetAtIso: globalRes.resetAtIso,
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(globalRes.retryAfterSeconds),
            "X-RateLimit-Limit": String(globalRes.limit),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": globalRes.resetAtIso,
          },
        },
      ),
    };
  }

  return {
    allowed: true,
    headers: {
      "X-RateLimit-Limit": String(ipRes.limit),
      "X-RateLimit-Remaining": String(ipRes.remaining),
      "X-RateLimit-Reset": ipRes.resetAtIso,
    },
  };
}
