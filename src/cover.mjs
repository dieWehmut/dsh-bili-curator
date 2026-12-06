/**
 * Cover resolution and download for image mode.
 *
 * Nothing in this module throws: resolveCover and downloadCover return null whenever no
 * usable image exists, and every rejection leaves a log line so the caller can fall back
 * to text delivery and say why.
 */

/** Same ceiling as the shared package's DEFAULT_MAX_IMAGE_BYTES. */
export const MAX_COVER_BYTES = 5 * 1024 * 1024;
/** Same fetcher budget as src/onebot.mjs. */
const COVER_TIMEOUT_MS = 15_000;
/** Item fields that may carry a cover, in priority order. Only the first usable one is used. */
const COVER_FIELDS = ['cover', 'coverUrl', 'cover_url', 'pic', 'image'];
const EXTENSIONS = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp' };

function coverUrl(value) {
  if (typeof value !== 'string') return null;
  // Take the first HTTP(S) token so markdown image syntax and trailing text still work.
  const match = value.match(/https?:\/\/[^\s"'<>)\]]+/i);
  if (!match) return null;
  let url;
  try { url = new URL(match[0]); } catch { return null; }
  // HTTP(S) only: file:, data:, javascript: and every other scheme are refused.
  return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null;
}

/**
 * Cover priority: exactly one image. Accepts one report item or a list of items and
 * returns the first usable HTTP(S) cover URL, or null when there is none.
 */
export function resolveCover(item) {
  if (Array.isArray(item)) {
    for (const one of item) {
      const url = resolveCover(one);
      if (url) return url;
    }
    return null;
  }
  if (!item || typeof item !== 'object') return null;
  for (const field of COVER_FIELDS) {
    const value = item[field];
    const url = coverUrl(Array.isArray(value) ? value[0] : value);
    if (url) return url;
  }
  return null;
}

/** Magic-number check from the adapter contract: PNG, JPEG, GIF or WebP, else null. */
export function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const head = buffer.subarray(0, 4);
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.toString('latin1') === 'GIF8') return 'gif';
  if (buffer.length >= 12 && head.toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** Always a name the shared package accepts: [A-Za-z0-9._-] and far below 100 characters. */
export function coverFilename(format) {
  return 'digest-cover.' + (EXTENSIONS[format] || 'jpg');
}

async function readCapped(response, limit) {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length > limit ? null : buffer;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return Buffer.concat(chunks, total);
}

function fail(errorLog, url, reason) {
  errorLog('[bili-group-report] 封面不可用（' + reason + '）：' + url);
  return null;
}

/**
 * Download one cover with the plugin's existing fetcher and timeout. Only HTTP(S),
 * content-type image/*, a legal magic number and at most maxBytes are accepted;
 * every other outcome logs the reason and returns null so the caller falls back to text.
 */
export async function downloadCover(url, { errorLog = console.error, maxBytes = MAX_COVER_BYTES } = {}) {
  const target = coverUrl(url);
  if (!target) return fail(errorLog, String(url), '封面 URL 无效或不是 HTTP(S)');
  let response;
  try {
    response = await fetch(target, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(COVER_TIMEOUT_MS) });
  } catch (error) {
    return fail(errorLog, target, '下载失败：' + (error?.message || error));
  }
  if (!response.ok) return fail(errorLog, target, '下载失败：HTTP ' + response.status);
  const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) return fail(errorLog, target, 'content-type 不是 image/*：' + (type || '空'));
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return fail(errorLog, target, '超过 ' + maxBytes + ' 字节上限');
  let buffer;
  try { buffer = await readCapped(response, maxBytes); }
  catch (error) { return fail(errorLog, target, '读取失败：' + (error?.message || error)); }
  if (!buffer) return fail(errorLog, target, '超过 ' + maxBytes + ' 字节上限');
  const format = detectImageFormat(buffer);
  if (!format) return fail(errorLog, target, '魔数不是 PNG/JPEG/GIF/WebP');
  return { buffer, format, contentType: type, url: target };
}
