export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:8080',
  'http://localhost:5173',
  'http://localhost:3000',
  'https://repo-comprehension-system.vercel.app',
];

export const RATE_LIMIT_DEFAULTS = {
  perIpMax: 15,
  perIpWindowSeconds: 60,
  dailyGlobalMax: 500,
} as const;

export type EnvLike = Record<string, string | undefined>;

export const isProductionEnv = (env: EnvLike = process.env): boolean => env.VERCEL_ENV === 'production';

export const isLocalhostOrigin = (origin: string): boolean => {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
};

export const parseOriginList = (value?: string): string[] =>
  (value?.split(',') ?? []).map((item) => item.trim()).filter(Boolean);

export const getAllowedOrigins = (env: EnvLike = process.env): string[] => {
  const configured = parseOriginList(env.ALLOWED_ORIGINS);
  const origins = configured.length > 0 ? configured : [...DEFAULT_ALLOWED_ORIGINS];
  if (isProductionEnv(env)) {
    return origins.filter((origin) => !isLocalhostOrigin(origin));
  }
  return origins;
};

export const normalizeOrigin = (origin?: string | null): string | undefined => {
  if (!origin) return undefined;
  try {
    return new URL(origin).origin;
  } catch {
    return undefined;
  }
};

export const isOriginAllowed = (
  normalizedOrigin: string | undefined,
  env: EnvLike = process.env
): boolean => Boolean(normalizedOrigin) && getAllowedOrigins(env).includes(normalizedOrigin as string);

export const hasUpstashConfig = (env: EnvLike = process.env): boolean =>
  Boolean(env.UPSTASH_REDIS_REST_URL?.trim() && env.UPSTASH_REDIS_REST_TOKEN?.trim());

/**
 * In Vercel production the endpoint must not run unmetered. Missing Upstash
 * credentials fail closed with 503, rather than skipping the limiter.
 */
export const shouldFailClosedForRateLimit = (env: EnvLike = process.env): boolean =>
  isProductionEnv(env) && !hasUpstashConfig(env);

const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const getPerIpLimit = (env: EnvLike = process.env): number =>
  parsePositiveInt(env.EXPLAIN_CODE_IP_LIMIT, RATE_LIMIT_DEFAULTS.perIpMax);

export const getDailyGlobalLimit = (env: EnvLike = process.env): number =>
  parsePositiveInt(env.EXPLAIN_CODE_DAILY_GLOBAL_LIMIT, RATE_LIMIT_DEFAULTS.dailyGlobalMax);

export const getMaxRequestBodyChars = (env: EnvLike = process.env, fallback: number): number =>
  parsePositiveInt(env.EXPLAIN_CODE_MAX_BODY_CHARS, fallback);

export const utcDateKey = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

export const secondsUntilNextUtcMidnight = (now: Date = new Date()): number => {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
};

export const perIpRateLimitKey = (ip: string): string => `ratelimit:ip:${ip}`;

export const dailyGlobalRateLimitKey = (now: Date = new Date()): string =>
  `ratelimit:global:daily:${utcDateKey(now)}`;

export type RedisCounter = {
  incr: (key: string) => Promise<number>;
  expire: (key: string, seconds: number) => Promise<unknown>;
};

export type RateLimitDecision =
  | { allowed: true }
  | { allowed: false; reason: 'per-ip' | 'daily-global'; retryAfterSeconds: number };

export async function applyRateLimits(
  redis: RedisCounter,
  ip: string,
  env: EnvLike = process.env,
  now: Date = new Date()
): Promise<RateLimitDecision> {
  const perIpMax = getPerIpLimit(env);
  const windowSeconds = RATE_LIMIT_DEFAULTS.perIpWindowSeconds;
  const ipKey = perIpRateLimitKey(ip);
  const ipCount = await redis.incr(ipKey);
  if (ipCount === 1) {
    await redis.expire(ipKey, windowSeconds);
  }
  if (ipCount > perIpMax) {
    return { allowed: false, reason: 'per-ip', retryAfterSeconds: windowSeconds };
  }

  const dailyMax = getDailyGlobalLimit(env);
  const dailyKey = dailyGlobalRateLimitKey(now);
  const dailyCount = await redis.incr(dailyKey);
  if (dailyCount === 1) {
    await redis.expire(dailyKey, secondsUntilNextUtcMidnight(now) + 86_400);
  }
  if (dailyCount > dailyMax) {
    return {
      allowed: false,
      reason: 'daily-global',
      retryAfterSeconds: secondsUntilNextUtcMidnight(now),
    };
  }

  return { allowed: true };
}

export const clientIpFromHeaders = (headers: Headers): string =>
  headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'anonymous';

export const corsOriginHeader = (
  requestOrigin: string | undefined,
  env: EnvLike = process.env
): string | undefined => {
  const normalizedOrigin = normalizeOrigin(requestOrigin);
  return isOriginAllowed(normalizedOrigin, env) ? normalizedOrigin : undefined;
};
