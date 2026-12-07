import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyRateLimits,
  corsOriginHeader,
  dailyGlobalRateLimitKey,
  DEFAULT_ALLOWED_ORIGINS,
  getAllowedOrigins,
  getDailyGlobalLimit,
  getMaxRequestBodyChars,
  getPerIpLimit,
  hasUpstashConfig,
  isLocalhostOrigin,
  isOriginAllowed,
  isProductionEnv,
  normalizeOrigin,
  perIpRateLimitKey,
  secondsUntilNextUtcMidnight,
  shouldFailClosedForRateLimit,
  type RedisCounter,
} from './explainCodeSecurity';

afterEach(() => {
  vi.restoreAllMocks();
});

const memoryRedis = (seed: Record<string, number> = {}): RedisCounter & { counts: Map<string, number> } => {
  const counts = new Map<string, number>(Object.entries(seed));
  return {
    counts,
    incr: async (key: string) => {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return next;
    },
    expire: async () => 1,
  };
};

describe('isProductionEnv', () => {
  it('is true only when VERCEL_ENV is production', () => {
    expect(isProductionEnv({ VERCEL_ENV: 'production' })).toBe(true);
    expect(isProductionEnv({ VERCEL_ENV: 'preview' })).toBe(false);
    expect(isProductionEnv({ VERCEL_ENV: 'development' })).toBe(false);
    expect(isProductionEnv({ NODE_ENV: 'production' })).toBe(false);
    expect(isProductionEnv({})).toBe(false);
  });
});

describe('isLocalhostOrigin', () => {
  it('recognises loopback hosts and rejects others', () => {
    expect(isLocalhostOrigin('http://localhost:8080')).toBe(true);
    expect(isLocalhostOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(isLocalhostOrigin('http://[::1]:3000')).toBe(true);
    expect(isLocalhostOrigin('https://repo-comprehension-system.vercel.app')).toBe(false);
    expect(isLocalhostOrigin('not a url')).toBe(false);
  });
});

describe('getAllowedOrigins', () => {
  it('uses the default list when ALLOWED_ORIGINS is unset', () => {
    expect(getAllowedOrigins({})).toEqual(DEFAULT_ALLOWED_ORIGINS);
  });

  it('parses a comma-separated override and trims entries', () => {
    expect(
      getAllowedOrigins({
        ALLOWED_ORIGINS: ' https://example.com , http://localhost:8080 ',
      })
    ).toEqual(['https://example.com', 'http://localhost:8080']);
  });

  it('drops localhost origins when VERCEL_ENV is production', () => {
    expect(
      getAllowedOrigins({
        VERCEL_ENV: 'production',
        ALLOWED_ORIGINS:
          'http://localhost:8080,http://127.0.0.1:5173,https://repo-comprehension-system.vercel.app',
      })
    ).toEqual(['https://repo-comprehension-system.vercel.app']);
  });

  it('keeps localhost origins outside production', () => {
    expect(
      getAllowedOrigins({
        VERCEL_ENV: 'preview',
        ALLOWED_ORIGINS: 'http://localhost:8080,https://example.com',
      })
    ).toEqual(['http://localhost:8080', 'https://example.com']);
  });
});

describe('origin helpers', () => {
  it('normalises a valid origin and rejects junk', () => {
    expect(normalizeOrigin('https://repo-comprehension-system.vercel.app/path')).toBe(
      'https://repo-comprehension-system.vercel.app'
    );
    expect(normalizeOrigin(':::')).toBeUndefined();
    expect(normalizeOrigin(undefined)).toBeUndefined();
  });

  it('does not allow a localhost origin in production even if it is in the env list', () => {
    const env = {
      VERCEL_ENV: 'production',
      ALLOWED_ORIGINS: 'http://localhost:8080,https://repo-comprehension-system.vercel.app',
    };
    expect(isOriginAllowed(normalizeOrigin('http://localhost:8080'), env)).toBe(false);
    expect(isOriginAllowed(normalizeOrigin('https://repo-comprehension-system.vercel.app'), env)).toBe(true);
    expect(corsOriginHeader('http://localhost:8080', env)).toBeUndefined();
    expect(corsOriginHeader('https://repo-comprehension-system.vercel.app', env)).toBe(
      'https://repo-comprehension-system.vercel.app'
    );
  });
});

describe('Upstash fail-closed policy', () => {
  it('requires both Redis URL and token', () => {
    expect(hasUpstashConfig({})).toBe(false);
    expect(hasUpstashConfig({ UPSTASH_REDIS_REST_URL: 'https://example.upstash.io' })).toBe(false);
    expect(
      hasUpstashConfig({
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'token',
      })
    ).toBe(true);
  });

  it('fails closed only in production when Redis is missing', () => {
    expect(shouldFailClosedForRateLimit({ VERCEL_ENV: 'production' })).toBe(true);
    expect(
      shouldFailClosedForRateLimit({
        VERCEL_ENV: 'production',
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'token',
      })
    ).toBe(false);
    expect(shouldFailClosedForRateLimit({ VERCEL_ENV: 'preview' })).toBe(false);
    expect(shouldFailClosedForRateLimit({})).toBe(false);
  });
});

describe('limit configuration', () => {
  it('uses documented defaults and positive integer overrides', () => {
    expect(getPerIpLimit({})).toBe(15);
    expect(getPerIpLimit({ EXPLAIN_CODE_IP_LIMIT: '20' })).toBe(20);
    expect(getPerIpLimit({ EXPLAIN_CODE_IP_LIMIT: '0' })).toBe(15);
    expect(getDailyGlobalLimit({})).toBe(500);
    expect(getDailyGlobalLimit({ EXPLAIN_CODE_DAILY_GLOBAL_LIMIT: '100' })).toBe(100);
    expect(getMaxRequestBodyChars({}, 2_500_000)).toBe(2_500_000);
    expect(getMaxRequestBodyChars({ EXPLAIN_CODE_MAX_BODY_CHARS: '1000' }, 2_500_000)).toBe(1000);
  });
});

describe('applyRateLimits', () => {
  const env = {
    EXPLAIN_CODE_IP_LIMIT: '2',
    EXPLAIN_CODE_DAILY_GLOBAL_LIMIT: '3',
  };
  const now = new Date('2026-12-06T15:00:00.000Z');

  it('allows requests under both the per-IP and daily global caps', async () => {
    const redis = memoryRedis();
    await expect(applyRateLimits(redis, '1.1.1.1', env, now)).resolves.toEqual({ allowed: true });
    await expect(applyRateLimits(redis, '1.1.1.1', env, now)).resolves.toEqual({ allowed: true });
    expect(redis.counts.get(perIpRateLimitKey('1.1.1.1'))).toBe(2);
    expect(redis.counts.get(dailyGlobalRateLimitKey(now))).toBe(2);
  });

  it('blocks a third request from the same IP in the window', async () => {
    const redis = memoryRedis();
    await applyRateLimits(redis, '1.1.1.1', env, now);
    await applyRateLimits(redis, '1.1.1.1', env, now);
    await expect(applyRateLimits(redis, '1.1.1.1', env, now)).resolves.toEqual({
      allowed: false,
      reason: 'per-ip',
      retryAfterSeconds: 60,
    });
  });

  it('blocks once the daily global cap is reached, even across IPs', async () => {
    const redis = memoryRedis();
    await applyRateLimits(redis, '1.1.1.1', env, now);
    await applyRateLimits(redis, '2.2.2.2', env, now);
    await applyRateLimits(redis, '3.3.3.3', env, now);
    await expect(applyRateLimits(redis, '4.4.4.4', env, now)).resolves.toEqual({
      allowed: false,
      reason: 'daily-global',
      retryAfterSeconds: secondsUntilNextUtcMidnight(now),
    });
  });
});
