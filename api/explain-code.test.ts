/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisState = {
  incr: vi.fn(async (_key: string) => 1),
  expire: vi.fn(async (_key: string, _seconds: number) => 1),
};

vi.mock('@upstash/redis', () => ({
  Redis: class {
    incr(key: string) {
      return redisState.incr(key);
    }
    expire(key: string, seconds: number) {
      return redisState.expire(key, seconds);
    }
  },
}));

const POST_ORIGIN = 'https://repo-comprehension-system.vercel.app';

const post = (init: { origin?: string; ip?: string; body?: string; env?: Record<string, string | undefined> }) => {
  if (init.env) {
    for (const [key, value] of Object.entries(init.env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return new Request('https://repo-comprehension-system.vercel.app/api/explain-code', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(init.origin ? { origin: init.origin } : {}),
      ...(init.ip ? { 'x-forwarded-for': init.ip } : {}),
    },
    body: init.body ?? JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
  });
};

const originalEnv = { ...process.env };

const resetEnv = () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  delete process.env.VERCEL_ENV;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.GEMINI_API_KEY;
  delete process.env.EXPLAIN_CODE_IP_LIMIT;
  delete process.env.EXPLAIN_CODE_DAILY_GLOBAL_LIMIT;
  delete process.env.EXPLAIN_CODE_MAX_BODY_CHARS;
};

beforeEach(() => {
  resetEnv();
  redisState.incr.mockReset();
  redisState.expire.mockReset();
  redisState.incr.mockImplementation(async () => 1);
  redisState.expire.mockImplementation(async () => 1);
});

afterEach(() => {
  resetEnv();
  vi.restoreAllMocks();
});

describe('explain-code handler rate limits', () => {
  it('returns 503 in production when Upstash is not configured (fail closed)', async () => {
    const { default: handler } = await import('./explain-code');
    const response = await handler(
      post({
        origin: POST_ORIGIN,
        env: { VERCEL_ENV: 'production' },
      })
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'Rate limiting is unavailable' });
    expect(redisState.incr).not.toHaveBeenCalled();
  });

  it('allows OPTIONS preflight in production even without Redis', async () => {
    process.env.VERCEL_ENV = 'production';
    const { default: handler } = await import('./explain-code');
    const response = await handler(
      new Request('https://repo-comprehension-system.vercel.app/api/explain-code', {
        method: 'OPTIONS',
        headers: { origin: POST_ORIGIN },
      })
    );
    expect(response.status).toBe(204);
  });

  it('does not fail closed in development when Redis is missing', async () => {
    const { default: handler } = await import('./explain-code');
    const response = await handler(post({ origin: 'http://localhost:8080' }));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Key not set' });
  });

  it('rejects localhost origins when VERCEL_ENV is production', async () => {
    const { default: handler } = await import('./explain-code');
    const response = await handler(
      post({
        origin: 'http://localhost:8080',
        env: {
          VERCEL_ENV: 'production',
          UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'token',
          ALLOWED_ORIGINS: 'http://localhost:8080,https://repo-comprehension-system.vercel.app',
        },
      })
    );
    expect(response.status).toBe(403);
    expect(redisState.incr).not.toHaveBeenCalled();
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('returns 429 when the per-IP limit is exceeded', async () => {
    redisState.incr.mockImplementation(async () => 16);
    const { default: handler } = await import('./explain-code');
    const response = await handler(
      post({
        origin: POST_ORIGIN,
        ip: '203.0.113.10',
        env: {
          VERCEL_ENV: 'production',
          UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'token',
        },
      })
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    await expect(response.json()).resolves.toEqual({ error: 'Too many requests' });
  });

  it('returns 429 when the daily global cap is exceeded', async () => {
    redisState.incr.mockImplementation(async (key: string) => (key.startsWith('ratelimit:global:daily:') ? 501 : 1));
    const { default: handler } = await import('./explain-code');
    const response = await handler(
      post({
        origin: POST_ORIGIN,
        env: {
          VERCEL_ENV: 'production',
          UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'token',
        },
      })
    );
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: 'Daily request budget exceeded' });
    expect(response.headers.get('Retry-After')).toBeTruthy();
  });

  it('returns 413 when the request body exceeds the size budget', async () => {
    const { default: handler } = await import('./explain-code');
    const response = await handler(
      post({
        origin: POST_ORIGIN,
        body: 'x'.repeat(50),
        env: {
          VERCEL_ENV: 'production',
          UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'token',
          EXPLAIN_CODE_MAX_BODY_CHARS: '20',
        },
      })
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: 'Request exceeds the Q&A size budget' });
  });
});
