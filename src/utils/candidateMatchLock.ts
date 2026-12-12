import { randomUUID } from 'crypto';
import { createLogger } from './errorHandling';

const logger = createLogger('CandidateMatchLock');

const LOCK_KEY = 'lock:candidate-match-or-create';
const LOCK_TTL_MS = 45_000;
const MAX_WAIT_MS = 30_000;
const REDIS_TIMEOUT_MS = 3_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The shared client retries forever (BullMQ needs that), so every call here gets its own time limit. */
function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis did not answer in time')), REDIS_TIMEOUT_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

interface LockClient {
  set(key: string, value: string, px: 'PX', ttl: number, nx: 'NX'): Promise<string | null>;
  eval(script: string, keys: number, key: string, value: string): Promise<unknown>;
}

/**
 * Runs "look for this person's profile, create one if there is none" one at a time across the API
 * and the workers. People send their CV, passport and certificates within seconds; without this,
 * two jobs both find nothing and both create a profile.
 *
 * The lock is a help, not a gate: if Redis is down or the wait is too long, fn still runs.
 */
export async function withCandidateMatchLock<T>(fn: () => Promise<T>, client?: LockClient): Promise<T> {
  const token = randomUUID();
  let held = false;
  let redis: LockClient | undefined = client;

  try {
    // Loaded here so importing this file never opens a Redis connection.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    redis = redis ?? ((require('../config/redis') as { redis: unknown }).redis as LockClient);
    const deadline = Date.now() + MAX_WAIT_MS;
    while (!held) {
      held = (await withTimeout(redis.set(LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX'))) === 'OK';
      if (held) break;
      if (Date.now() >= deadline) {
        logger.warn('Waited too long for the candidate lock; continuing without it');
        break;
      }
      await sleep(150 + Math.floor(Math.random() * 150));
    }
  } catch (err) {
    logger.warn('Candidate lock unavailable; continuing without it', { error: err instanceof Error ? err.message : String(err) });
  }

  try {
    return await fn();
  } finally {
    if (held && redis) {
      // Only remove our own lock: after the time limit it may belong to someone else.
      await withTimeout(
        redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, LOCK_KEY, token)
      ).catch(() => undefined);
    }
  }
}
