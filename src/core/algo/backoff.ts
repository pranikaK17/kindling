import { hashString } from './hash';

/**
 * Retry policy for the persistent job queue (§7.7).
 *
 * Exponential with ±20% jitter — the standard shape (AWS Architecture Blog,
 * "Exponential Backoff and Jitter"), because without jitter every job that
 * failed during one network blip retries in lockstep. The jitter is derived
 * from the job id rather than `Math.random()`, so a retry schedule is
 * reproducible in a test and after a reload.
 */

export interface RetryPolicy {
  baseMs: number;
  capMs: number;
  maxAttempts: number;
}

export const RETRY: RetryPolicy = {
  baseMs: 5_000,
  capMs: 60 * 60_000,
  /** 5s, 10s, 20s, 40s — then give up. Past that it is not a blip. */
  maxAttempts: 5,
};

/** Delay before the next try, after `attempts` tries have been made (≥1). */
export function backoffDelay(attempts: number, jitterKey: string, policy = RETRY): number {
  const exponent = Math.max(0, attempts - 1);
  const envelope = Math.min(policy.capMs, policy.baseMs * 2 ** exponent);
  const unit = hashString(`${jitterKey}:${attempts}`) / 4294967296;
  return Math.max(1, Math.min(policy.capMs, Math.round(envelope * (0.8 + 0.4 * unit))));
}

export const retriesExhausted = (attempts: number, policy = RETRY): boolean =>
  attempts >= policy.maxAttempts;
