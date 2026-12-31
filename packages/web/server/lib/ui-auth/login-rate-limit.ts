import type { Request, Response } from '../shared/http-contracts.js';
import { rateLimitKey } from '../security/client-address.js';
import { parsePositiveIntWithDefault } from '../shared/parse-int.js';

interface RateLimitRecord {
  count: number;
  // Attempts reserved but not yet settled (#2103).
  inFlight?: number;
  lastAttempt: number;
  lockedUntil?: number;
}

interface RateLimitHeaders {
  limit: number;
  remaining: number;
  reset: number;
}

type RateLimitResult = RateLimitHeaders & (
  { allowed: true } | { allowed: false; retryAfter: number; locked: boolean }
);

// A positive whole number of attempts from the environment, else the default.
// The strict plain-decimal judgement lives in shared/parse-int.js (design
// #802 phase 2, #804): a bare Number(...) would silently honour '-5' (lockout
// after one failure), '2.9', and '1e3' (a 1000-attempt budget) for the login
// brute-force limit. The exported name is kept for its importers.
export const readRateLimitMaxAttempts = parsePositiveIntWithDefault;

const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = readRateLimitMaxAttempts(process.env.OPENCHAMBER_RATE_LIMIT_MAX_ATTEMPTS, 10);
const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1000;
const RATE_LIMIT_CLEANUP_MS = 60 * 60 * 1000;
const RATE_LIMIT_NO_IP_MAX_ATTEMPTS = readRateLimitMaxAttempts(process.env.OPENCHAMBER_RATE_LIMIT_NO_IP_MAX_ATTEMPTS, 3);

const loginRateLimiter = new Map<string, RateLimitRecord>();
let rateLimitCleanupTimer: ReturnType<typeof setInterval> | null = null;

const getRateLimitKey = (req: Request) => rateLimitKey(req, 'rate-limit:no-ip');

const maxAttemptsFor = (key: string) => (key === 'rate-limit:no-ip' ? RATE_LIMIT_NO_IP_MAX_ATTEMPTS : RATE_LIMIT_MAX_ATTEMPTS);

const checkRateLimit = async (req: Request): Promise<RateLimitResult> => {
  const key = getRateLimitKey(req);

  const now = Date.now();
  const maxAttempts = maxAttemptsFor(key);

  const record = loginRateLimiter.get(key);

  if (record?.lockedUntil && now < record.lockedUntil) {
    return {
      allowed: false,
      retryAfter: Math.ceil((record.lockedUntil - now) / 1000),
      locked: true,
      limit: maxAttempts,
      remaining: 0,
      reset: Math.ceil(record.lockedUntil / 1000)
    };
  }

  if (record?.lockedUntil && now >= record.lockedUntil) {
    loginRateLimiter.delete(key);
  }

  if (!record || now - record.lastAttempt > RATE_LIMIT_WINDOW_MS) {
    // Reserve the slot this attempt is about to use (#2103). Admission
    // and failure accounting are separate calls, so without an
    // in-flight count every concurrent attempt reads the same
    // pre-attempt counter and the per-IP budget is exceeded before
    // the first failure is recorded. recordFailedAttempt converts a
    // reservation into a counted failure; clearRateLimit (success)
    // deletes the record, reservations included.
    loginRateLimiter.set(key, { count: 0, inFlight: 1, lastAttempt: now });
    return {
      allowed: true,
      limit: maxAttempts,
      remaining: maxAttempts - 1,
      reset: Math.ceil((now + RATE_LIMIT_WINDOW_MS) / 1000)
    };
  }

  if (record.count >= maxAttempts) {
    const lockedUntil = now + RATE_LIMIT_LOCKOUT_MS;
    loginRateLimiter.set(key, { count: record.count + 1, inFlight: record.inFlight || 0, lastAttempt: now, lockedUntil });
    return {
      allowed: false,
      retryAfter: Math.ceil(RATE_LIMIT_LOCKOUT_MS / 1000),
      locked: true,
      limit: maxAttempts,
      remaining: 0,
      reset: Math.ceil(lockedUntil / 1000)
    };
  }

  // Throttle (without locking out) when the recorded failures plus
  // the attempts currently in flight already fill the budget (#2103):
  // the in-flight attempts may still succeed and clear the record, so
  // this is a transient rejection, not a lockout.
  const inFlight = record.inFlight || 0;
  const reset = Math.ceil((record.lastAttempt + RATE_LIMIT_WINDOW_MS) / 1000);
  if (record.count + inFlight >= maxAttempts) {
    return {
      allowed: false,
      retryAfter: 1,
      locked: false,
      limit: maxAttempts,
      remaining: 0,
      reset
    };
  }

  loginRateLimiter.set(key, { count: record.count, inFlight: inFlight + 1, lastAttempt: record.lastAttempt });
  return {
    allowed: true,
    limit: maxAttempts,
    remaining: maxAttempts - record.count - inFlight - 1,
    reset
  };
};

export const recordFailedAttempt = async (req: Request) => {
  const key = getRateLimitKey(req);

  const now = Date.now();
  const record = loginRateLimiter.get(key);

  const expired = !record || now - record.lastAttempt > RATE_LIMIT_WINDOW_MS;
  loginRateLimiter.set(key, {
    count: expired ? 1 : record.count + 1,
    inFlight: expired ? 0 : Math.max(0, (record.inFlight || 0) - 1),
    lastAttempt: now,
  });
};

export const clearRateLimit = async (req: Request) => {
  const key = getRateLimitKey(req);

  loginRateLimiter.delete(key);
};

const cleanupRateLimitRecords = () => {
  const now = Date.now();
  for (const [key, record] of loginRateLimiter.entries()) {
    const isExpired = record.lockedUntil && now >= record.lockedUntil;
    const isStale = now - record.lastAttempt > RATE_LIMIT_CLEANUP_MS;
    if (isExpired || isStale) {
      loginRateLimiter.delete(key);
    }
  }
};

export const startRateLimitCleanup = () => {
  if (!rateLimitCleanupTimer) {
    rateLimitCleanupTimer = setInterval(cleanupRateLimitRecords, RATE_LIMIT_CLEANUP_MS);
    rateLimitCleanupTimer.unref();
  }
};

export const admitLoginAttempt = async (req: Request, res: Response) => {
  const rateLimitResult = await checkRateLimit(req);

  res.setHeader('X-RateLimit-Limit', rateLimitResult.limit);
  res.setHeader('X-RateLimit-Remaining', rateLimitResult.remaining);
  res.setHeader('X-RateLimit-Reset', rateLimitResult.reset);

  if (!rateLimitResult.allowed) {
    res.setHeader('Retry-After', rateLimitResult.retryAfter);
    res.status(429).json({
      error: 'Too many login attempts, please try again later',
      retryAfter: rateLimitResult.retryAfter,
    });
    return false;
  }
  return true;
};

export const disposeLoginRateLimit = () => {
  loginRateLimiter.clear();
  if (rateLimitCleanupTimer) {
    clearInterval(rateLimitCleanupTimer);
    rateLimitCleanupTimer = null;
  }
};
