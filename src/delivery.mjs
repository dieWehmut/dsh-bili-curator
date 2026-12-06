import { DeliveryError, InputError } from './errors.mjs';
import { withRetry } from './retry.mjs';

export async function loadDelivery(specifier) {
  let module;
  try { module = await import(specifier); }
  catch (error) {
    throw new InputError('PDF 模式需要 dsh-digest-delivery；无法加载 ' + specifier + '。请安装共享包或设置 DSH_DIGEST_DELIVERY_MODULE=file:///...。', { cause: error });
  }
  for (const name of ['formatDigestText', 'createDigestPdf', 'deliverDigest']) {
    if (typeof module[name] !== 'function') throw new InputError('dsh-digest-delivery 缺少导出 ' + name + '()');
  }
  return module;
}

/**
 * The shared adapter owns rendering and upload. createDigestPdf returns a Buffer
 * internally; callers never pass a PDF path and never upload a second time.
 */
export async function sendPdf(config, digest) {
  const delivery = await loadDelivery(config.deliveryModule);
  const pdf = await renderCuratorPdf(delivery, digest);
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
    });
  } catch (error) {
    if (error instanceof InputError) throw error;
    const failure = new DeliveryError('PDF 投递失败：' + (error.message || error), { cause: error });
    failure.exitCode = 1;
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
