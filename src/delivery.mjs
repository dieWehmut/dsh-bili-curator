import { DeliveryError, InputError } from './errors.mjs';
import { withRetry } from './retry.mjs';

/** Explicit transport budget handed to the shared package (its own single retry layer). */
export const SHARED_TRANSPORT_ATTEMPTS = 3;
const SHARED_MAX_RETRY_DELAY_MS = 30_000;
/** Statuses the shared package retries itself. */
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Shared codes that describe an unusable response: never retried by anyone. */
const PROTOCOL_CODES = new Set([
  'INVALID_JSON',
  'INVALID_ONEBOT_RESPONSE',
  'INVALID_RETCODE',
  'ONEBOT_ASYNC_PENDING',
  'INVALID_ONEBOT_DATA',
]);

function sharedCode(error) {
  return typeof error?.code === 'string' ? error.code : '';
}

/** Protocol/data-class failures keep exit code 2 and are never retried. */
function isProtocolFailure(error) {
  return PROTOCOL_CODES.has(sharedCode(error));
}

/**
 * The curator retries only failures the shared layer refused on its first response
 * (details.attempts === 1, e.g. an OneBot business error). Anything the shared layer
 * already retried (details.attempts > 1) stays a single layer, and protocol/data-class
 * failures plus non-retryable HTTP statuses are never retried at all.
 */
function isCuratorRetryable(error) {
  if (isProtocolFailure(error)) return false;
  if (sharedCode(error) === 'HTTP_ERROR' && !RETRYABLE_HTTP_STATUSES.has(error?.details?.status)) return false;
  const attempts = Number(error?.details?.attempts);
  if (Number.isFinite(attempts) && attempts > 1) return false;
  return true;
}

function clampRetryDelay(value) {
  const delayMs = Number(value);
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  return Math.min(Math.trunc(delayMs), SHARED_MAX_RETRY_DELAY_MS);
}

export async function loadDelivery(specifier, modeLabel = 'PDF') {
  let module;
  try { module = await import(specifier); }
  catch (error) {
    throw new InputError(modeLabel + ' 模式需要 dsh-digest-delivery；无法加载 ' + specifier + '。请安装共享包或设置 DSH_DIGEST_DELIVERY_MODULE=file:///...。', { cause: error });
  }
  for (const name of ['formatDigestText', 'createDigestPdf', 'deliverDigest']) {
    if (typeof module[name] !== 'function') throw new InputError('dsh-digest-delivery 缺少导出 ' + name + '()');
  }
  return module;
}

/**
 * Image mode: exactly one cover image through the shared adapter, with the same single
 * retry layer as PDF. Only ok === true together with confirmation === 'confirmed' counts
 * as delivered; anything else throws so the caller never marks the videos as sent.
 */
export async function sendImage(config, digest, { image, filename } = {}) {
  const delivery = await loadDelivery(config.deliveryModule, '图片');
  if (!Buffer.isBuffer(image) || image.length === 0) throw new InputError('图片模式需要封面图片 Buffer');
  const imageText = config.imageWithText ? await delivery.formatDigestText(digest) : undefined;
  return withRetry(() => uploadImage(delivery, config, digest, { image, filename, imageText }), {
    retries: config.deliveryRetries,
    delayMs: config.retryDelayMs,
  });
}

async function uploadImage(delivery, config, digest, { image, filename, imageText }) {
  let result;
  try {
    result = await delivery.deliverDigest(digest, {
      mode: 'image', image,
      ...(filename === undefined ? {} : { imageFilename: filename }),
      ...(imageText === undefined ? {} : { imageText }),
      imageTextMode: config.imageTextAttached ? 'attached' : 'separate',
      allowRemote: false,
      endpoint: config.endpoint,
      token: config.token,
      groupId: config.groupId,
      // Explicit budgets identical to PDF: the shared package owns transport retries, so the
      // curator never stacks a second retry on top of an already retried failure.
      maxAttempts: SHARED_TRANSPORT_ATTEMPTS,
      retryDelayMs: clampRetryDelay(config.retryDelayMs),
    });
  } catch (error) {
    if (error instanceof InputError) throw error;
    const failure = new DeliveryError('图片投递失败：' + (error.message || error), { cause: error });
    failure.exitCode = isProtocolFailure(error) ? 2 : 1;
    failure.retryable = isCuratorRetryable(error);
    throw failure;
  }
  if (result?.ok !== true || result?.confirmation !== 'confirmed') {
    // An unconfirmed response may already have put part of the message on the wire
    // (separate text before the image), so it is neither retried nor counted as delivered.
    const failure = new DeliveryError('图片投递未获确认（ok=' + String(result?.ok) + '，confirmation=' + String(result?.confirmation) + '），不标记已发送');
    failure.exitCode = 1;
    failure.retryable = false;
    throw failure;
  }
  return result;
}

/**
 * The shared adapter owns rendering and upload. createDigestPdf returns a Buffer
 * internally; callers never pass a PDF path and never upload a second time.
 */
export async function sendPdf(config, digest) {
  const delivery = await loadDelivery(config.deliveryModule);
  const pdf = await renderCuratorPdf(delivery, digest);
  // Single curator layer: it only re-runs uploads the shared layer refused outright.
  return withRetry(() => uploadPdf(delivery, config, digest, pdf), {
    retries: config.deliveryRetries,
    delayMs: config.retryDelayMs,
  });
}

async function uploadPdf(delivery, config, digest, pdf) {
  try {
    return await delivery.deliverDigest(digest, {
      mode: 'pdf', pdf,
      allowRemote: false,
      endpoint: config.endpoint,
      token: config.token,
      groupId: config.groupId,
      // Explicit budgets: the shared package retries transport failures itself, so the
      // curator never stacks a second retry on top of an already retried failure.
      maxAttempts: SHARED_TRANSPORT_ATTEMPTS,
      retryDelayMs: clampRetryDelay(config.retryDelayMs),
    });
  } catch (error) {
    if (error instanceof InputError) throw error;
    const failure = new DeliveryError('PDF 投递失败：' + (error.message || error), { cause: error });
    failure.exitCode = isProtocolFailure(error) ? 2 : 1;
    failure.retryable = isCuratorRetryable(error);
    throw failure;
  }
}

/**
 * Shared renderers ignore curator-only review fields. Append a valid final
 * digest item so the review tail is present in both dry-run and uploaded PDF.
 * The original report remains untouched.
 */
export function digestForPdf(digest) {
  if (!digest.review) return digest;
  return {
    ...digest,
    items: [
      ...digest.items,
      {
        title: '存疑复核（不计入已发送视频）',
        source: digest.source,
        publishedAt: digest.generatedAt,
        summary: '',
        url: 'https://www.bilibili.com/',
        body: digest.review,
      },
    ],
  };
}

/** Render once, then hand the exact same Buffer to the shared uploader. */
export async function renderCuratorPdf(delivery, digest) {
  const input = digestForPdf(digest);
  if (typeof delivery.renderPdfBuffer === 'function') {
    const pdf = await delivery.renderPdfBuffer(input);
    if (!Buffer.isBuffer(pdf)) throw new InputError('PDF 渲染器必须返回 Buffer');
    return pdf;
  }
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const temporary = await mkdtemp(join(tmpdir(), 'bili-curator-pdf-'));
  try {
    const pdf = await delivery.createDigestPdf(input, { outputPath: join(temporary, 'digest.pdf') });
    if (!Buffer.isBuffer(pdf)) throw new InputError('PDF 渲染器必须返回 Buffer');
    return pdf;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
