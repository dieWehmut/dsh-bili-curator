/**
 * Cover resolution and download for image mode.
 *
 * Nothing in this module throws: resolveCover and downloadCover return null whenever no
 * usable image exists, and every rejection leaves a log line so the caller can fall back
 * to text delivery and say why. The one exception is a caller signal that is already
 * aborted, or aborts while the host is being resolved: that propagates, so a cancellation
 * is never reported as "this cover is unusable".
 *
 * SSRF: a cover URL is attacker-influenced input, so the host of the first request and of
 * every redirect hop is judged before a connection is opened. Loopback, private,
 * link-local/cloud-metadata and other non-public addresses are refused, hostnames are
 * resolved and every returned record is judged, and redirects are followed by hand.
 */

import { lookup as dnsLookup } from 'node:dns/promises';

/** Same ceiling as the shared package's DEFAULT_MAX_IMAGE_BYTES. */
export const MAX_COVER_BYTES = 5 * 1024 * 1024;
/** Same fetcher budget as src/onebot.mjs. */
const COVER_TIMEOUT_MS = 15_000;
/** Redirect hops a cover download may follow; every hop is judged again before it is fetched. */
export const MAX_COVER_REDIRECTS = 3;
/** Statuses whose Location header is followed by hand; Response.ok is false for all of them. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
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
 * Strict dotted-decimal IPv4. Non-canonical numeric forms (127.1, 0x7f.1, 2130706433) are
 * deliberately not accepted: the guard only ever feeds this the hostname of a WHATWG URL,
 * which has already normalised every one of them to a dotted quad.
 */
function parseIPv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseGroup(text) {
  return /^[0-9a-f]{1,4}$/i.test(text) ? Number.parseInt(text, 16) : Number.NaN;
}

/** IPv6 with optional brackets, optional :: compression and an optional trailing IPv4. */
function parseIPv6(text) {
  if (!text.includes(':')) return null;
  let input = text;
  const lastColon = input.lastIndexOf(':');
  const tail = input.slice(lastColon + 1);
  if (tail.includes('.')) {
    const embedded = parseIPv4(tail);
    if (!embedded) return null;
    input = input.slice(0, lastColon + 1)
      + ((embedded[0] << 8) | embedded[1]).toString(16) + ':'
      + ((embedded[2] << 8) | embedded[3]).toString(16);
  }
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const rest = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  if (head.length + rest.length > 8) return null;
  // Without :: all eight groups must be present; with :: it must stand for at least one.
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + rest.length > 7) return null;
  const groups = new Array(8).fill(0);
  for (let i = 0; i < head.length; i += 1) groups[i] = parseGroup(head[i]);
  for (let i = 0; i < rest.length; i += 1) groups[8 - rest.length + i] = parseGroup(rest[i]);
  return groups.some((value) => Number.isNaN(value)) ? null : groups;
}

/**
 * An address literal, or null for a hostname. A zone id (fe80::1%eth0, which a resolver can
 * return) is not part of the address and is dropped before parsing, so a scoped link-local
 * address is still judged as link-local instead of slipping through as "not an address".
 */
function parseAddress(host) {
  if (typeof host !== 'string' || host === '') return null;
  let bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const zone = bare.indexOf('%');
  if (zone !== -1) bare = bare.slice(0, zone);
  if (bare.includes(':')) {
    const groups = parseIPv6(bare);
    return groups ? { kind: 'v6', groups } : null;
  }
  const octets = parseIPv4(bare);
  return octets ? { kind: 'v4', octets } : null;
}

function blockedV4([a, b, c]) {
  if (a === 0) return '0.0.0.0/8 本网络地址';
  if (a === 10) return '10.0.0.0/8 私网地址';
  if (a === 100 && (b & 0xc0) === 0x40) return '100.64.0.0/10 CGNAT 地址';
  if (a === 127) return '127.0.0.0/8 环回地址';
  if (a === 169 && b === 254) return '169.254.0.0/16 链路本地与云元数据地址';
  if (a === 172 && b >= 16 && b <= 31) return '172.16.0.0/12 私网地址';
  if (a === 192 && b === 0 && c === 0) return '192.0.0.0/24 IETF 协议保留地址';
  if (a === 192 && b === 0 && c === 2) return '192.0.2.0/24 文档地址';
  if (a === 192 && b === 88 && c === 99) return '192.88.99.0/24 6to4 中继地址';
  if (a === 192 && b === 168) return '192.168.0.0/16 私网地址';
  if (a === 198 && (b === 18 || b === 19)) return '198.18.0.0/15 基准测试地址';
  if (a === 198 && b === 51 && c === 100) return '198.51.100.0/24 文档地址';
  if (a === 203 && b === 0 && c === 113) return '203.0.113.0/24 文档地址';
  if (a >= 224 && a <= 239) return '224.0.0.0/4 组播地址';
  if (a >= 240) return '240.0.0.0/4 保留地址';
  return null;
}

function blockedV6(groups) {
  const zeroPrefix = (count) => groups.slice(0, count).every((value) => value === 0);
  const embeddedV4 = (high, low) => [high >> 8, high & 0xff, low >> 8, low & 0xff];
  if (groups.every((value) => value === 0)) return '::/128 未指定地址';
  if (zeroPrefix(7) && groups[7] === 1) return '::1/128 环回地址';
  if (zeroPrefix(5) && groups[5] === 0xffff) {
    const reason = blockedV4(embeddedV4(groups[6], groups[7]));
    return reason ? '::ffff:0:0/96 映射的 ' + reason : null;
  }
  if (zeroPrefix(6)) return '::/96 IPv4 兼容地址';
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((value) => value === 0)) {
    const reason = blockedV4(embeddedV4(groups[6], groups[7]));
    return reason ? '64:ff9b::/96 NAT64 映射的 ' + reason : null;
  }
  if (groups[0] === 0x2002) {
    const reason = blockedV4(embeddedV4(groups[1], groups[2]));
    return reason ? '2002::/16 6to4 映射的 ' + reason : null;
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return 'fc00::/7 唯一本地地址';
  if ((groups[0] & 0xffc0) === 0xfe80) return 'fe80::/10 链路本地地址';
  if ((groups[0] & 0xffc0) === 0xfec0) return 'fec0::/10 站点本地地址';
  if ((groups[0] & 0xff00) === 0xff00) return 'ff00::/8 组播地址';
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return '2001:db8::/32 文档地址';
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return '100::/64 丢弃地址';
  return null;
}

/**
 * Why this address must never be fetched, or null when it is public (or not an address at
 * all: a hostname is judged after DNS by hostRefusal). Exported so the ranges can be
 * asserted directly.
 */
export function blockedAddress(host) {
  const parsed = parseAddress(host);
  if (!parsed) return null;
  return parsed.kind === 'v4' ? blockedV4(parsed.octets) : blockedV6(parsed.groups);
}

/** Every record for the hostname, or a rejection as soon as the signal aborts. */
async function resolveAll(hostname, lookup, signal) {
  let onAbort;
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) { reject(signal.reason); return; }
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([lookup(hostname, { all: true }), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Why this URL must not be fetched, or null when it may be. The verdict is taken on
 * new URL(url).hostname, which the WHATWG parser has already normalised: 2130706433,
 * 0177.0.0.1, 0x7f.1, 127.1 and example.com@127.0.0.1 all arrive here as 127.0.0.1. A
 * hostname is resolved and EVERY record is judged, so a public-A + private-A answer cannot
 * slip through; a resolver failure rejects and the caller decides.
 */
async function hostRefusal(url, lookup, signal) {
  const { hostname } = new URL(url);
  const parsed = parseAddress(hostname);
  if (parsed) return parsed.kind === 'v4' ? blockedV4(parsed.octets) : blockedV6(parsed.groups);
  const records = await resolveAll(hostname, lookup, signal);
  if (!Array.isArray(records) || records.length === 0) return 'DNS 未返回任何地址';
  for (const record of records) {
    const address = typeof record === 'string' ? record : record?.address;
    const reason = blockedAddress(address);
    if (reason) return 'DNS 解析到 ' + address + '（' + reason + '）';
  }
  return null;
}

/**
 * Download one cover with the plugin's existing fetcher and timeout. Only HTTP(S),
 * content-type image/*, a legal magic number and at most maxBytes are accepted;
 * every other outcome logs the reason and returns null so the caller falls back to text.
 *
 * The host of the first request and of every redirect hop must pass hostRefusal, and a
 * hostname is ALWAYS resolved before a connection is opened: no transport is exempt, because
 * a caller-supplied fetch or a wrapped globalThis.fetch may be a real one. The lookup option
 * exists for tests, where an explicit resolver pins the answer instead of hitting DNS.
 */
export async function downloadCover(url, {
  errorLog = console.error,
  maxBytes = MAX_COVER_BYTES,
  fetch: fetchImpl,
  lookup,
  signal,
} = {}) {
  // Cancellation is never "no cover": an aborted caller signal propagates.
  if (signal?.aborted) throw signal.reason;

  const target = coverUrl(url);
  if (!target) return fail(errorLog, String(url), '封面 URL 无效或不是 HTTP(S)');

  // Every hostname is resolved whatever transport is used; only an explicit lookup replaces
  // the system resolver, and that option exists so tests can pin an answer instead of hitting DNS.
  const resolve = lookup ?? dnsLookup;
  const timeout = AbortSignal.timeout(COVER_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  /** Log and report true when this URL must not be fetched. */
  const refused = async (candidate) => {
    let reason;
    try {
      reason = await hostRefusal(candidate, resolve, combined);
    } catch (error) {
      // A caller cancellation propagates; this module's own budget stays a recoverable null.
      if (signal?.aborted) throw signal.reason;
      fail(errorLog, candidate, 'DNS 解析失败：' + (error?.message || error));
      return true;
    }
    if (!reason) return false;
    fail(errorLog, candidate, '拒绝私网/元数据地址：' + reason);
    return true;
  };

  if (await refused(target)) return null;

  const doFetch = fetchImpl ?? globalThis.fetch;
  let current = target;
  let response;
  for (let hop = 0; ; hop += 1) {
    try {
      response = await doFetch(current, { method: 'GET', redirect: 'manual', signal: combined });
    } catch (error) {
      return fail(errorLog, current, '下载失败：' + (error?.message || error));
    }
    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
    if (!location) break;
    if (hop >= MAX_COVER_REDIRECTS) {
      return fail(errorLog, current, '重定向超过 ' + MAX_COVER_REDIRECTS + ' 跳上限');
    }
    let next;
    try { next = new URL(location, current).toString(); }
    catch { return fail(errorLog, current, '重定向目标无效：' + location); }
    if (!['http:', 'https:'].includes(new URL(next).protocol)) {
      return fail(errorLog, current, '重定向目标不是 HTTP(S)：' + next);
    }
    // Release this hop's body before the next request so no socket stays half-read.
    try { await response.body?.cancel(); } catch { /* absent or already consumed */ }
    if (await refused(next)) return null;
    current = next;
  }

  if (!response.ok) return fail(errorLog, current, '下载失败：HTTP ' + response.status);
  const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) return fail(errorLog, current, 'content-type 不是 image/*：' + (type || '空'));
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return fail(errorLog, current, '超过 ' + maxBytes + ' 字节上限');
  let buffer;
  try { buffer = await readCapped(response, maxBytes); }
  catch (error) { return fail(errorLog, current, '读取失败：' + (error?.message || error)); }
  if (!buffer) return fail(errorLog, current, '超过 ' + maxBytes + ' 字节上限');
  const format = detectImageFormat(buffer);
  if (!format) return fail(errorLog, current, '魔数不是 PNG/JPEG/GIF/WebP');
  return { buffer, format, contentType: type, url: target };
}
