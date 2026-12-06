// Minimal, dependency-free PDF writer for testing the shared-package contract.
// It embeds a Chinese UTF-16BE string in a marked-content stream. The OneBot
// integration test verifies bytes and Chinese text without external packages.
function makePdf(digest) {
  const chinese = digest.title + '\n' + digest.items.map((item) => item.title + '\n' + item.summary).join('\n') + '\n' + (digest.review || '');
  // Keep literal UTF-16BE bytes in the content stream so tests can assert them.
  const stream = Buffer.concat([
    Buffer.from('BT /F1 12 Tf 72 760 Td (\xFE\xFF', 'latin1'),
    Buffer.from(chinese, 'utf16le').swap16(),
    Buffer.from(') Tj ET', 'latin1'),
  ]);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    Buffer.concat([
      Buffer.from('<< /Length ' + stream.length + ' >>\nstream\n', 'latin1'),
      stream,
      Buffer.from('\nendstream', 'latin1'),
    ]),
    '<< /Type /Font /Subtype /Type0 /BaseFont /MockChinese /Encoding /Identity-H /DescendantFonts [] >>',
  ];
  let output = Buffer.from('%PDF-1.4\n', 'latin1');
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(output.length);
    output = Buffer.concat([
      output,
      Buffer.from((i + 1) + ' 0 obj\n', 'latin1'),
      Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1'),
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
  }
  const xref = output.length;
  let trailer = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) trailer += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  trailer += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.concat([output, Buffer.from(trailer, 'latin1')]);
}

export async function formatDigestText(digest) {
  return [digest.title, ...digest.items.map((item) => item.title + '\n' + item.summary + '\n' + item.url), digest.review || ''].filter(Boolean).join('\n\n');
}

export async function renderPdfBuffer(digest) {
  return makePdf(digest);
}

export async function createDigestPdf(digest, { outputPath } = {}) {
  const pdf = makePdf(digest);
  if (outputPath) await (await import('node:fs/promises')).writeFile(outputPath, pdf);
  return pdf;
}

/** Mirrors dsh-digest-delivery: image mode keeps the shared package's own single retry layer. */
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_IMAGE_FILENAME = 'digest-cover.jpg';
const IMAGE_FILENAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Options of every deliverDigest call, so consumer tests can assert the contract arguments. */
export const deliveredOptions = [];

/** Same shape as the shared package's DeliveryError: code + action + details drive the curator's classification. */
class MockDeliveryError extends Error {
  constructor(code, message, { action, cause, details } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DeliveryError';
    this.code = code;
    if (action !== undefined) this.action = action;
    if (details !== undefined) this.details = details;
  }
}

function hasImageSignature(buffer) {
  if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('latin1') === 'GIF8') return true;
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return true;
  return false;
}

function endpointUrl(endpoint, { allowRemote = false } = {}) {
  const url = new URL(endpoint);
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('endpoint must use HTTP or HTTPS');
  if (!(allowRemote || (loopback && url.protocol === 'http:'))) {
    throw new TypeError('remote and HTTPS endpoints require explicit allowRemote: true; loopback defaults to plain HTTP only');
  }
  if (url.username || url.password) throw new TypeError('endpoint must not contain credentials; use the token option');
  if (url.search || url.hash) throw new TypeError('endpoint must not contain a query or fragment');
  return url;
}

async function parseResponse(response, action) {
  const text = await response.text();
  let payload;
  let jsonError;
  try { payload = JSON.parse(text); } catch (cause) { jsonError = cause; }
  if (!response.ok) {
    throw new MockDeliveryError('HTTP_ERROR', 'OneBot HTTP request failed with status ' + response.status, {
      action,
      cause: jsonError,
      details: { status: response.status, retcode: payload?.retcode, message: payload?.message ?? payload?.msg ?? payload?.wording },
    });
  }
  if (jsonError) throw new MockDeliveryError('INVALID_JSON', 'OneBot returned invalid JSON', { action, cause: jsonError });
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new MockDeliveryError('INVALID_ONEBOT_RESPONSE', 'OneBot response must be a JSON object', { action });
  }
  if (!Object.hasOwn(payload, 'retcode') || !Number.isSafeInteger(payload.retcode)) {
    throw new MockDeliveryError('INVALID_RETCODE', 'OneBot response must contain an integer retcode', { action, details: { retcode: payload.retcode } });
  }
  if (payload.retcode !== 0 || (Object.hasOwn(payload, 'status') && !['ok', 'async'].includes(payload.status))) {
    throw new MockDeliveryError('ONEBOT_ERROR', 'OneBot action ' + action + ' failed: ' + (payload.message ?? payload.msg ?? payload.wording ?? 'retcode ' + payload.retcode), {
      action,
      details: { retcode: Number(payload.retcode), status: payload.status, message: payload.message ?? payload.msg ?? payload.wording, data: payload.data },
    });
  }
  if (payload.status === 'async') {
    throw new MockDeliveryError('ONEBOT_ASYNC_PENDING', 'OneBot action ' + action + ' was accepted asynchronously; delivery is not confirmed', { action, details: { retcode: 0, status: payload.status, data: payload.data } });
  }
  if (!Object.hasOwn(payload, 'data') || payload.data === null || payload.data === undefined) {
    throw new MockDeliveryError('INVALID_ONEBOT_DATA', 'OneBot action ' + action + ' succeeded without the required non-null result data', { action, details: { retcode: 0, status: payload.status, data: payload.data } });
  }
  return payload;
}

function mockRetryable(error) {
  return ['TIMEOUT', 'TRANSPORT_ERROR'].includes(error.code)
    || (error.code === 'HTTP_ERROR' && RETRYABLE_HTTP_STATUSES.has(error.details?.status));
}

/** The shared package's single transport retry layer: at most maxAttempts, protocol errors never retried. */
async function requestWithRetry({ url, action, params, token, maxAttempts = 3, retryDelayMs = 200 }) {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
        },
        body: JSON.stringify(params),
      });
      return { payload: await parseResponse(response, action), attempts };
    } catch (cause) {
      const error = cause instanceof MockDeliveryError
        ? cause
        : new MockDeliveryError('TRANSPORT_ERROR', 'OneBot transport failed: ' + (cause?.message ?? String(cause)), { action, cause });
      error.details = { ...error.details, attempts, maxAttempts };
      if (attempts >= maxAttempts || !mockRetryable(error)) throw error;
      const backoff = retryDelayMs * 2 ** (attempts - 1);
      if (backoff > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(backoff, 300_000)));
    }
  }
}

function truncateCodePoints(text, limit) {
  const points = Array.from(text);
  return points.length <= limit ? text : points.slice(0, limit).join('');
}

async function deliverImage(digest, options) {
  const { image, imageFilename, imageText, imageTextMode, groupId, userId, token, maxAttempts, retryDelayMs, maxChars } = options;
  const url = endpointUrl(options.endpoint, { allowRemote: options.allowRemote === true });
  if (!Buffer.isBuffer(image)) {
    throw new MockDeliveryError('INVALID_IMAGE_DATA', 'image must be a Buffer containing PNG, JPEG, GIF, or WebP data', { details: { received: image === null ? 'null' : typeof image } });
  }
  const limit = Number.isSafeInteger(options.maxImageBytes) && options.maxImageBytes > 0 ? options.maxImageBytes : DEFAULT_MAX_IMAGE_BYTES;
  if (image.length > limit) {
    throw new MockDeliveryError('IMAGE_TOO_LARGE', 'image exceeds ' + limit + ' bytes', { details: { bytes: image.length, maxImageBytes: limit } });
  }
  if (!hasImageSignature(image)) {
    throw new MockDeliveryError('INVALID_IMAGE_DATA', 'image must begin with a PNG, JPEG, GIF, or WebP signature', { details: { bytes: image.length } });
  }
  const name = imageFilename == null ? DEFAULT_IMAGE_FILENAME : imageFilename;
  if (typeof name !== 'string' || !IMAGE_FILENAME_PATTERN.test(name)) {
    throw new MockDeliveryError('INVALID_IMAGE_FILENAME', 'imageFilename must be 1-100 characters from [A-Za-z0-9._-]', { details: { imageFilename: typeof name === 'string' ? name : typeof name } });
  }
  if (imageText != null && typeof imageText !== 'string') throw new TypeError('imageText must be a string when provided');
  const textMode = imageTextMode == null ? 'separate' : imageTextMode;
  if (textMode !== 'separate' && textMode !== 'attached') throw new TypeError("imageTextMode must be 'separate' or 'attached'");
  const text = typeof imageText === 'string' && imageText.length > 0 ? imageText : null;

  const toGroup = groupId !== undefined;
  const action = toGroup ? 'send_group_msg' : 'send_private_msg';
  const idKey = toGroup ? 'group_id' : 'user_id';
  const id = toGroup ? groupId : userId;
  const target = toGroup ? 'group' : 'private';
  const targetFields = toGroup ? { groupId } : { userId };
  const imageSegment = { type: 'image', data: { file: 'base64://' + image.toString('base64') } };
  const request = { url: new URL(url.pathname.replace(/\/$/, '') + '/' + action, url).href, action, token, maxAttempts, retryDelayMs };

  if (text === null || textMode === 'attached') {
    // One request: the optional text segment precedes the image segment in the same message.
    const message = text === null ? [imageSegment] : [{ type: 'text', data: { text } }, imageSegment];
    const { payload, attempts } = await requestWithRetry({ ...request, params: { [idKey]: id, message } });
    return { ok: true, mode: 'image', action, target, ...targetFields, filename: name, retcode: payload.retcode, data: payload.data, attempts, confirmation: 'confirmed', textSent: text !== null };
  }

  // separate: a plain text message first, then the image; each step has its own retry budget.
  const { attempts: textAttempts } = await requestWithRetry({ ...request, params: { [idKey]: id, message: truncateCodePoints(text, maxChars === undefined ? 12_000 : maxChars) } });
  try {
    const { payload, attempts: imageAttempts } = await requestWithRetry({ ...request, params: { [idKey]: id, message: [imageSegment] } });
    return { ok: true, mode: 'image', action, target, ...targetFields, filename: name, retcode: payload.retcode, data: payload.data, attempts: textAttempts + imageAttempts, confirmation: 'confirmed', textSent: true };
  } catch (error) {
    if (!(error instanceof MockDeliveryError)) throw error;
    // The text already reached the chat, so this is reported instead of rejected: callers must not resend it.
    const details = error.details ?? {};
    return {
      ok: false,
      mode: 'image',
      action,
      target,
      ...targetFields,
      filename: name,
      retcode: typeof details.retcode === 'number' ? details.retcode : null,
      data: details.data ?? null,
      attempts: textAttempts + (typeof details.attempts === 'number' ? details.attempts : 0),
      confirmation: 'failed',
      textSent: true,
      error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) },
    };
  }
}

export async function deliverDigest(digest, options) {
  deliveredOptions.push(options);
  if (options.mode === 'image') return deliverImage(digest, options);
  if (options.mode !== 'pdf') throw new Error('test mock only supports pdf');
  const pdf = options.pdf || await createDigestPdf(digest);
  if (!Buffer.isBuffer(pdf)) throw new Error('PDF must be a Buffer');
  if (options.allowRemote !== false) throw new Error('PDF delivery must disable remote assets');
  const response = await fetch(options.endpoint + '/upload_group_file', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { authorization: 'Bearer ' + options.token } : {}),
    },
    body: JSON.stringify({
      group_id: options.groupId,
      file: 'base64://' + pdf.toString('base64'),
      name: options.filename || 'bili-digest.pdf',
    }),
  });
  const result = await response.json();
  if (result.status !== 'ok' || (result.retcode !== undefined && result.retcode !== 0)) {
    throw new Error('mock PDF upload rejected');
  }
  return result;
}
