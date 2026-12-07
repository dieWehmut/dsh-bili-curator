import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from '../src/cli.mjs';
import { readConfig } from '../src/config.mjs';
import { parseReport } from '../src/report.mjs';
import { MAX_COVER_BYTES, coverFilename, detectImageFormat, downloadCover, resolveCover } from '../src/cover.mjs';
import { deliveredOptions } from './delivery-mock.mjs';

const baseReport = await readFile(new URL('./fixtures/report.md', import.meta.url), 'utf8');
const deliveryModule = pathToFileURL(fileURLToPath(new URL('./delivery-mock.mjs', import.meta.url))).href;
/** Loopback HTTP, the only shape the shared package accepts with allowRemote: false. */
const ONEBOT = 'http://127.0.0.1:3000';
const COVER = 'http://cover.mock/BV1AAA111.png';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const NL = '\n';

const now = () => new Date('2026-12-05T10:00:00+08:00');
/** cover.mock does not resolve; the guard still judges every host, so pin a public answer for it. */
const coverLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const io = () => {
  const lines = [], errors = [];
  return { lines, errors, log: (line) => lines.push(line), errorLog: (line) => errors.push(line), lookup: coverLookup };
};
async function state(file) { return JSON.parse(await readFile(file, 'utf8')); }

function withCover(url) {
  const marker = '**标题**：中文视频：深度测试';
  assert.ok(baseReport.includes(marker), 'fixture keeps the expected title line');
  return baseReport.replace(marker, marker + NL + '**封面链接**：' + url);
}

async function fixture(markdown = baseReport) {
  const root = await mkdtemp(join(tmpdir(), 'bili-curator-image-'));
  await mkdir(join(root, 'out'));
  await writeFile(join(root, 'out', '2026-12-05.md'), markdown);
  return {
    root,
    stateFile: join(root, 'state', 'state.json'),
    env: {
      BILI_DUTY_HOME: root,
      BILI_GROUP_STATE: join(root, 'state', 'state.json'),
      BILI_GROUP_ID: '123456',
      BILI_NODE_UIN: '424242',
      BILI_RETRY_DELAY_MS: '0',
      DSH_DIGEST_DELIVERY_MODULE: deliveryModule,
    },
  };
}

function okResponse() {
  return Response.json({ status: 'ok', retcode: 0, data: { message_id: 1 } });
}

/**
 * One fetch mock for both lanes: the cover host answers the GET download and every other
 * host is the OneBot endpoint, so cover download and delivery share the plugin's fetcher.
 */
function startFetchMock(t, {
  cover = () => new Response(PNG, { headers: { 'content-type': 'image/png' } }),
  send = () => okResponse(),
} = {}) {
  const requests = [];
  const coverRequests = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === 'cover.mock') {
      coverRequests.push(url.href);
      return cover(url, init);
    }
    const action = url.pathname.slice(1);
    const payload = init.body ? JSON.parse(init.body) : {};
    const headers = Object.fromEntries(new Headers(init.headers));
    const request = { action, payload, headers };
    requests.push(request);
    return send(action, payload, request);
  });
  return { requests, coverRequests };
}

function imageSegmentOf(request) {
  const message = request.payload.message;
  assert.ok(Array.isArray(message), 'image messages are OneBot segment arrays');
  const segment = message.find((one) => one.type === 'image');
  assert.ok(segment, 'an image segment is present');
  return segment;
}

test('resolveCover takes the first usable HTTP(S) cover and never more than one', () => {
  assert.equal(resolveCover({ cover: COVER }), COVER);
  assert.equal(resolveCover({ pic: COVER, image: 'http://cover.mock/other.png' }), COVER);
  assert.equal(resolveCover({ cover: '![封面](' + COVER + ')' }), COVER);
  assert.equal(resolveCover({ cover: 'ftp://cover.mock/a.png' }), null);
  assert.equal(resolveCover({ cover: 'data:image/png;base64,AAAA' }), null);
  assert.equal(resolveCover({}), null);
  assert.equal(resolveCover(null), null);
  assert.equal(resolveCover([{ cover: '' }, { coverUrl: COVER }]), COVER);
});

test('detectImageFormat accepts exactly the four contract signatures', () => {
  assert.equal(MAX_COVER_BYTES, 5 * 1024 * 1024);
  assert.equal(detectImageFormat(PNG), 'png');
  assert.equal(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.equal(detectImageFormat(Buffer.from('GIF89a')), 'gif');
  assert.equal(detectImageFormat(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), 'webp');
  assert.equal(detectImageFormat(Buffer.from('RIFF____WAVE')), null);
  assert.equal(detectImageFormat(Buffer.from('not an image')), null);
  assert.equal(detectImageFormat('png'), null);
  assert.equal(coverFilename('png'), 'digest-cover.png');
  assert.equal(coverFilename('jpeg'), 'digest-cover.jpg');
  assert.equal(coverFilename('unknown'), 'digest-cover.jpg');
});

test('parseReport exposes the cover field and never mistakes it for a title', () => {
  const parsed = parseReport(withCover(COVER));
  assert.equal(parsed.items[0].cover, COVER);
  assert.equal(parsed.items[0].title, '中文视频：深度测试');
  assert.equal(parsed.items[1].cover, '');

  const untitled = parseReport('# B站日报' + NL + NL + '### BV1CCC333' + NL + '**封面链接**：' + COVER + NL + '**UP主**：作者' + NL);
  assert.equal(untitled.items[0].cover, COVER);
  assert.equal(untitled.items[0].title, '');
});

test('downloadCover only accepts http(s) images with a legal signature and size', async (t) => {
  const errors = [];
  const errorLog = (line) => errors.push(line);
  let handler = () => new Response(PNG, { headers: { 'content-type': 'image/png' } });
  t.mock.method(globalThis, 'fetch', async (input, init) => handler(new URL(input), init));

  const good = await downloadCover(COVER, { errorLog, lookup: coverLookup });
  assert.ok(good);
  assert.equal(good.format, 'png');
  assert.equal(good.contentType, 'image/png');
  assert.equal(good.url, COVER);
  assert.ok(good.buffer.equals(PNG));
  assert.deepEqual(errors, []);

  assert.equal(await downloadCover('ftp://cover.mock/a.png', { errorLog }), null);
  assert.equal(await downloadCover('file:///etc/passwd', { errorLog }), null);

  handler = () => new Response('missing', { status: 404 });
  assert.equal(await downloadCover(COVER, { errorLog, lookup: coverLookup }), null);

  handler = () => new Response(PNG, { headers: { 'content-type': 'text/html' } });
  assert.equal(await downloadCover(COVER, { errorLog, lookup: coverLookup }), null);

  handler = () => new Response(Buffer.from('not an image'), { headers: { 'content-type': 'image/png' } });
  assert.equal(await downloadCover(COVER, { errorLog, lookup: coverLookup }), null);

  handler = () => new Response(PNG, { headers: { 'content-type': 'image/png' } });
  assert.equal(await downloadCover(COVER, { errorLog, maxBytes: 8, lookup: coverLookup }), null);

  handler = () => { throw new TypeError('cover host unreachable'); };
  assert.equal(await downloadCover(COVER, { errorLog, lookup: coverLookup }), null);

  assert.equal(errors.length, 7);
  assert.ok(errors[0].includes('封面 URL 无效或不是 HTTP(S)'));
  assert.ok(errors[1].includes('封面 URL 无效或不是 HTTP(S)'));
  assert.ok(errors[2].includes('下载失败：HTTP 404'));
  assert.ok(errors[3].includes('content-type 不是 image/*'));
  assert.ok(errors[4].includes('魔数不是 PNG/JPEG/GIF/WebP'));
  assert.ok(errors[5].includes('超过 8 字节上限'));
  assert.ok(errors[6].includes('下载失败：cover host unreachable'));
});

test('image mode downloads one cover and sends exactly one image message', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
  assert.equal(code, 0);
  assert.deepEqual(mock.coverRequests, [COVER]);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_msg']);
  const request = mock.requests[0];
  assert.equal(request.payload.group_id, 123456);
  assert.equal(request.payload.message.length, 1);
  assert.equal(request.payload.message[0].type, 'image');
  assert.equal(request.payload.message[0].data.file, 'base64://' + PNG.toString('base64'));
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
  assert.match(output.lines.join(NL), /已以图片发送 2 个视频到群 123456/);
  assert.deepEqual(output.errors, []);

  const options = deliveredOptions.at(-1);
  assert.equal(options.mode, 'image');
  assert.equal(options.allowRemote, false);
  assert.equal(options.maxAttempts, 3);
  assert.equal(options.imageTextMode, 'separate');
  assert.equal(options.imageText, undefined);
  assert.equal(options.imageFilename, 'digest-cover.png');
  assert.equal(options.groupId, 123456);
  assert.ok(Buffer.isBuffer(options.image));
  assert.ok(options.image.equals(PNG));
});

test('image mode without a cover falls back to text delivery and logs why', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture();
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
  assert.equal(code, 0);
  assert.deepEqual(mock.coverRequests, []);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_forward_msg']);
  assert.ok(output.errors.some((line) => line.includes('图片模式退回 text：报告未提供可用封面')));
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
  assert.match(output.lines.join(NL), /已以合并转发发送/);
  assert.equal(deliveredOptions.length, 0, 'the shared package is never called without an image');
});

const coverFailures = [
  ['HTTP 404', () => new Response('missing', { status: 404 })],
  ['a network failure', () => { throw new TypeError('cover host unreachable'); }],
  ['a non-image content type', () => new Response(PNG, { headers: { 'content-type': 'text/html; charset=utf-8' } })],
  ['a foreign magic number', () => new Response(Buffer.from('not an image'), { headers: { 'content-type': 'image/png' } })],
];
for (const [name, cover] of coverFailures) {
  test('image mode falls back to text when the cover download fails: ' + name, async (t) => {
    deliveredOptions.length = 0;
    const f = await fixture(withCover(COVER));
    const mock = startFetchMock(t, { cover });
    const output = io();
    const code = await run([], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
    assert.equal(code, 0);
    assert.deepEqual(mock.coverRequests, [COVER]);
    assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_forward_msg']);
    assert.ok(output.errors.some((line) => line.includes('封面不可用')));
    assert.ok(output.errors.some((line) => line.includes('图片模式退回 text：封面下载失败（' + COVER + '）')));
    assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
    assert.equal(deliveredOptions.length, 0);
  });
}

test('an unconfirmed image response never marks the videos as sent and never resends the text', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture(withCover(COVER));
  let call = 0;
  const mock = startFetchMock(t, {
    send: () => {
      call += 1;
      return call === 1 ? okResponse() : Response.json({ status: 'failed', retcode: 100, message: 'mock failure' });
    },
  });
  const output = io();
  const code = await run([], {
    env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image', BILI_IMAGE_WITH_TEXT: 'true' },
    now, ...output,
  });
  assert.equal(code, 1);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_msg', 'send_group_msg']);
  assert.equal(typeof mock.requests[0].payload.message, 'string');
  assert.equal(imageSegmentOf(mock.requests[1]).data.file, 'base64://' + PNG.toString('base64'));
  assert.ok(output.errors.some((line) => line.includes('图片投递未获确认')));
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
  assert.equal(deliveredOptions.length, 1);
});

test('ok without confirmation=confirmed is treated as not delivered', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture(withCover(COVER));
  const pendingModule = join(f.root, 'pending-delivery.mjs');
  await writeFile(pendingModule, [
    'import * as base from ' + JSON.stringify(deliveryModule) + ';',
    'export const formatDigestText = base.formatDigestText;',
    'export const createDigestPdf = base.createDigestPdf;',
    'export const renderPdfBuffer = base.renderPdfBuffer;',
    'export async function deliverDigest(digest, options) {',
    '  const result = await base.deliverDigest(digest, options);',
    "  return { ...result, confirmation: 'pending' };",
    '}',
    '',
  ].join(NL));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], {
    env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image', DSH_DIGEST_DELIVERY_MODULE: pathToFileURL(pendingModule).href },
    now, ...output,
  });
  assert.equal(code, 1);
  assert.equal(mock.requests.length, 1, 'an unconfirmed response is never retried');
  assert.ok(output.errors.some((line) => line.includes('图片投递未获确认（ok=true，confirmation=pending）')));
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
});

test('image HTTP 503 is retried only inside the shared package: exactly 3 requests and no second layer', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t, { send: () => new Response('{"status":"failed","retcode":100}', { status: 503 }) });
  const output = io();
  const code = await run([], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
  assert.equal(code, 1);
  assert.equal(mock.requests.length, 3);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_msg', 'send_group_msg', 'send_group_msg']);
  assert.equal(deliveredOptions.length, 1, 'the curator does not re-run an upload the shared layer already retried');
  assert.equal(deliveredOptions[0].maxAttempts, 3);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
  assert.ok(output.errors.some((line) => line.includes('图片投递失败')));
});

const protocolFailures = [
  ['invalid JSON', () => new Response('not JSON', { status: 200 })],
  ['async acceptance', () => Response.json({ status: 'async', retcode: 0, data: {} })],
];
for (const [name, send] of protocolFailures) {
  test('image protocol failures are never retried and exit 2: ' + name, async (t) => {
    deliveredOptions.length = 0;
    const f = await fixture(withCover(COVER));
    const mock = startFetchMock(t, { send });
    const output = io();
    const code = await run([], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
    assert.equal(code, 2);
    assert.equal(mock.requests.length, 1);
    assert.equal(deliveredOptions.length, 1);
    await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
  });
}

test('imageWithText sends the text first and the image second (separate)', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], {
    env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image', BILI_IMAGE_WITH_TEXT: 'true' },
    now, ...output,
  });
  assert.equal(code, 0);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_msg', 'send_group_msg']);
  assert.equal(typeof mock.requests[0].payload.message, 'string');
  assert.ok(mock.requests[0].payload.message.includes('B站日报 2026-12-05'));
  assert.equal(mock.requests[1].payload.message.length, 1);
  assert.equal(imageSegmentOf(mock.requests[1]).data.file, 'base64://' + PNG.toString('base64'));
  assert.equal(deliveredOptions[0].imageTextMode, 'separate');
  assert.equal(typeof deliveredOptions[0].imageText, 'string');
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
});

test('imageTextAttached sends one message with the text segment before the image', async (t) => {
  deliveredOptions.length = 0;
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], {
    env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image', BILI_IMAGE_WITH_TEXT: '1', BILI_IMAGE_TEXT_ATTACHED: 'on' },
    now, ...output,
  });
  assert.equal(code, 0);
  assert.equal(mock.requests.length, 1);
  const message = mock.requests[0].payload.message;
  assert.deepEqual(message.map((segment) => segment.type), ['text', 'image']);
  assert.ok(message[0].data.text.includes('B站日报 2026-12-05'));
  assert.equal(message[1].data.file, 'base64://' + PNG.toString('base64'));
  assert.equal(deliveredOptions[0].imageTextMode, 'attached');
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
});

test('image dry-run downloads no cover, calls no OneBot action and writes no state', async (t) => {
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run(['--dry-run'], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
  assert.equal(code, 0);
  assert.deepEqual(mock.coverRequests, []);
  assert.deepEqual(mock.requests, []);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
  assert.match(output.lines.join(NL), /将以图片形式发送/);
  assert.ok(output.lines.join(NL).includes('封面：' + COVER));
});

test('--force in image mode bypasses the gate but never writes state', async (t) => {
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run(['--force'], { env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image' }, now, ...output });
  assert.equal(code, 0);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_msg']);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
});

test('image mode without the shared package fails with exit 2 and never falls back to text', async (t) => {
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], {
    env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image', DSH_DIGEST_DELIVERY_MODULE: 'file:///definitely/missing/delivery.mjs' },
    now, ...output,
  });
  assert.equal(code, 2);
  assert.deepEqual(mock.requests, []);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
  assert.ok(output.errors.some((line) => line.includes('模式需要 dsh-digest-delivery')));
});

test('image switches default to false, accept boolean-ish values and reject anything else', () => {
  const base = { BILI_GROUP_ID: '123456' };
  const defaults = readConfig({ ...base, BILI_GROUP_MODE: 'image' }, []);
  assert.equal(defaults.mode, 'image');
  assert.equal(defaults.imageWithText, false);
  assert.equal(defaults.imageTextAttached, false);
  const on = readConfig({ ...base, BILI_IMAGE_WITH_TEXT: 'YES', BILI_IMAGE_TEXT_ATTACHED: 'off' }, []);
  assert.equal(on.imageWithText, true);
  assert.equal(on.imageTextAttached, false);
  assert.equal(readConfig({ ...base, BILI_IMAGE_WITH_TEXT: '' }, []).imageWithText, false);
  assert.throws(() => readConfig({ ...base, BILI_IMAGE_WITH_TEXT: 'maybe' }, []), /仅支持 true 或 false/);
  assert.throws(() => readConfig({ ...base, BILI_IMAGE_TEXT_ATTACHED: '2' }, []), /仅支持 true 或 false/);
  assert.throws(() => readConfig({ ...base, BILI_GROUP_MODE: 'video' }, []), /仅支持 text、pdf 或 image/);
  assert.equal(readConfig({ ...base, BILI_GROUP_MODE: 'text' }, []).mode, 'text');
  assert.equal(readConfig({ ...base, BILI_GROUP_MODE: 'pdf' }, []).mode, 'pdf');
});

test('an invalid image switch exits 2 before any network or state write', async (t) => {
  const f = await fixture(withCover(COVER));
  const mock = startFetchMock(t);
  const output = io();
  const code = await run([], {
    env: { ...f.env, BILI_ONEBOT_URL: ONEBOT, BILI_GROUP_MODE: 'image', BILI_IMAGE_WITH_TEXT: 'maybe' },
    now, ...output,
  });
  assert.equal(code, 2);
  assert.deepEqual(mock.coverRequests, []);
  assert.deepEqual(mock.requests, []);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
});
