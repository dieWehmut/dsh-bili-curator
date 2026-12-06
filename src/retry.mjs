import { setTimeout as delay } from 'node:timers/promises';

/** Hard cap on additional curator-level attempts, so the total stays bounded. */
export const MAX_RETRIES = 10;

/**
 * The curator owns exactly ONE retry layer. `retries` counts ADDITIONAL attempts, so an
 * operation runs at most retries + 1 times (retries is clamped to [0, MAX_RETRIES]).
 * Backoff is deterministic (delayMs * 2 ** attempt) — never randomised — so the
 * deterministic delivery compatibility tests stay stable.
 */
export async function withRetry(operation, { retries = 2, delayMs = 200 } = {}) {
  const budget = Math.min(MAX_RETRIES, Math.max(0, Math.trunc(Number(retries) || 0)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= budget || !isRetryable(error)) throw error;
      if (delayMs > 0) await delay(delayMs * 2 ** attempt);
    }
  }
}

/**
 * Protocol/data-class failures, explicit unsupported actions and failures the shared
 * package already retried are never retried again; transport and OneBot failures are.
 */
export function isRetryable(error) {
  if (error?.retryable === false) return false;
  if (error?.name === 'DeliveryError' && error?.exitCode !== 1) return false;
  return true;
}
