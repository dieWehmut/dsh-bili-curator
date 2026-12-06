import test from 'node:test';
import assert from 'node:assert/strict';
import { withRetry } from '../src/retry.mjs';
import { readConfig } from '../src/config.mjs';

test('retry is bounded and preserves the final failure', async () => {
  let attempts = 0;
  const failure = new Error('temporary');
  await assert.rejects(withRetry(() => {
    attempts++;
    throw failure;
  }, { retries: 2, delayMs: 0 }), (error) => error === failure);
  assert.equal(attempts, 3);

  const success = await withRetry(() => {
    attempts++;
    return 'delivered';
  }, { retries: 0, delayMs: 0 });
  assert.equal(success, 'delivered');
  assert.equal(attempts, 4);
});

test('retry counts are additional attempts, including zero retries', async () => {
  for (const [retries, expectedAttempts] of [[0, 1], [1, 2]]) {
    let attempts = 0;
    await assert.rejects(withRetry(() => {
      attempts++;
      throw new Error('persistent failure');
    }, { retries, delayMs: 0 }), /persistent failure/);
    assert.equal(attempts, expectedAttempts);
  }
});

test('non-retryable errors stop immediately', async () => {
  let attempts = 0;
  const failure = Object.assign(new Error('invalid response'), { name: 'DeliveryError', exitCode: 2 });
  await assert.rejects(withRetry(() => {
    attempts++;
    throw failure;
  }, { retries: 5, delayMs: 0 }), (error) => error === failure);
  assert.equal(attempts, 1);
});

test('delivery retry configuration rejects unsafe values', () => {
  assert.equal(readConfig({}, []).deliveryRetries, 2);
  assert.equal(readConfig({ BILI_DELIVERY_RETRIES: '0' }, []).deliveryRetries, 0);
  assert.throws(() => readConfig({ BILI_DELIVERY_RETRIES: '-1' }, []), /非负整数/);
  assert.throws(() => readConfig({ BILI_RETRY_DELAY_MS: '1.5' }, []), /非负整数/);
});
