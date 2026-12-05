import { setTimeout as delay } from 'node:timers/promises';

export async function withRetry(operation, { retries = 2, delayMs = 200 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const protocolError = error?.name === 'DeliveryError' && error?.exitCode !== 1;
      if (attempt >= retries || error?.retryable === false || protocolError) throw error;
      if (delayMs > 0) await delay(delayMs * 2 ** attempt);
    }
  }
}
