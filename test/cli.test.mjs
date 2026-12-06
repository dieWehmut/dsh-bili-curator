import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run, runCli } from '../src/cli.mjs';
import { startOneBotMock } from './onebot-mock.mjs';

const report = await readFile(new URL('./fixtures/report.md', import.meta.url), 'utf8');
const deliveryModule = pathToFileURL(fileURLToPath(new URL('./delivery-mock.mjs', import.meta.url))).href;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'bili-curator-'));
  await mkdir(join(root, 'out'));
  await writeFile(join(root, 'out', '2026-12-05.md'), report);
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

const now = () => new Date('2026-12-05T10:00:00+08:00');
const io = () => {
  const lines = [], errors = [];
  return { lines, errors, log: (line) => lines.push(line), errorLog: (line) => errors.push(line) };
};
async function state(file) { return JSON.parse(await readFile(file, 'utf8')); }

test('text dry-run performs no network and no state writes', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const output = io();
  const code = await run(['--dry-run'], {
    env: { ...f.env, BILI_ONEBOT_URL: mock.endpoint, DSH_DIGEST_DELIVERY_MODULE: 'file:///definitely/missing/delivery.mjs' }, now, ...output,
  });
  assert.equal(code, 0);
  assert.equal(mock.requests.length, 0);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
  assert.match(output.lines.join('\n'), /中文视频：深度测试/);
  assert.doesNotMatch(output.lines.join('\n'), /存疑复核/, 'legacy text dry-run does not add review tail');
});

test('text sends merged forwards, gates duplicates, and writes state only after success', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint };
  assert.equal(await run([], { env, now, ...io() }), 0);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].action, 'send_group_forward_msg');
  assert.equal(mock.requests[0].payload.group_id, 123456);
  assert.equal(mock.requests[0].payload.messages.length, 2);
  for (const node of mock.requests[0].payload.messages) {
    assert.equal(node.type, 'node');
    assert.equal(node.data.uin, '424242');
    assert.equal(typeof node.data.content, 'string');
  }
  assert.doesNotMatch(JSON.stringify(mock.requests), /BV1REVIEW/);
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);

  const before = await readFile(f.stateFile, 'utf8');
  assert.equal(await run([], { env, now, ...io() }), 0);
  assert.equal(mock.requests.length, 1, 'duplicate run sends nothing');
  assert.equal(await readFile(f.stateFile, 'utf8'), before);
});

test('text failure falls back, returns 1 on total failure and does not write state', async (t) => {
  const f = await fixture();
  const fallback = startOneBotMock(t, { failActions: ['send_group_forward_msg'] });
  let env = { ...f.env, BILI_ONEBOT_URL: fallback.endpoint };
  assert.equal(await run([], { env, now, ...io() }), 0);
  assert.deepEqual(fallback.requests.map((r) => r.action), ['send_group_forward_msg', 'send_forward_msg']);
  assert.equal((await state(f.stateFile)).sent.length, 2);

  const g = await fixture();
  const failed = startOneBotMock(t, { failActions: ['send_group_forward_msg', 'send_forward_msg'] });
  env = { ...g.env, BILI_ONEBOT_URL: failed.endpoint };
  assert.equal(await run([], { env, now, ...io() }), 1);
  assert.equal(failed.requests.filter((request) => request.action === 'send_group_forward_msg').length, 3);
  await assert.rejects(readFile(g.stateFile), { code: 'ENOENT' });
});

test('pdf uses only upload_group_file, sends valid Chinese PDF, and never forward nodes', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MODE: 'pdf', BILI_ONEBOT_TOKEN: 'secret' };
  assert.equal(await run([], { env, now, ...io() }), 0);
  assert.deepEqual(mock.requests.map((r) => r.action), ['upload_group_file']);
  assert.equal(mock.requests[0].payload.group_id, 123456);
  assert.equal(mock.requests[0].payload.name, 'bili-digest.pdf');
  assert.equal(mock.requests[0].headers.authorization, 'Bearer secret');
  assert.match(mock.requests[0].payload.file, /^base64:\/\/[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(mock.requests[0].pdf.subarray(0, 8).toString(), '%PDF-1.4');
  assert.match(mock.requests[0].pdf.toString(), /%%EOF/);
  assert.equal(mock.requests[0].pdf.includes(Buffer.from('中文视频：深度测试', 'utf16le').swap16()), true);
  assert.equal(mock.requests[0].pdf.includes(Buffer.from('存疑复核', 'utf16le').swap16()), true);
  assert.doesNotMatch(JSON.stringify(mock.requests), /send_group_forward_msg|send_forward_msg|"type":"node"/);
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
});

test('pdf failure returns 1, preserves state, and pdf dry-run has no network/state writes', async (t) => {
  const f = await fixture();
  await mkdir(join(f.root, 'state'), { recursive: true });
  const old = { date: '2026-12-05', sent: ['BV1OLD'], lastSentAt: 'old' };
  await writeFile(f.stateFile, JSON.stringify(old));
  const mock = startOneBotMock(t, { failActions: ['upload_group_file'] });
  let env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MODE: 'pdf' };
  assert.equal(await run([], { env, now, ...io() }), 1);
  assert.deepEqual(await state(f.stateFile), old);

  const dry = startOneBotMock(t);
  env = { ...f.env, BILI_ONEBOT_URL: dry.endpoint, BILI_GROUP_MODE: 'pdf' };
  assert.equal(await run(['--dry-run'], { env, now, ...io() }), 0);
  assert.equal(dry.requests.length, 0);
  assert.deepEqual(await state(f.stateFile), old);
});

test('cross-day resets old sent gate and MAX applies before delivery', async (t) => {
  const f = await fixture();
  await mkdir(join(f.root, 'state'), { recursive: true });
  await writeFile(f.stateFile, JSON.stringify({ date: '2026-12-04', sent: ['BV1AAA111', 'BV1BBB222'], lastSentAt: 'old' }));
  const mock = startOneBotMock(t);
  const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MAX: '1' };
  assert.equal(await run([], { env, now, ...io() }), 0);
  assert.equal(mock.requests[0].payload.messages.length, 1);
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111']);
  assert.equal((await state(f.stateFile)).date, '2026-12-05');
});

test('--force bypasses gate but never changes state, in both modes', async (t) => {
  for (const mode of ['text', 'pdf']) {
    const f = await fixture();
    await mkdir(join(f.root, 'state'), { recursive: true });
    const old = { date: '2026-12-05', sent: ['BV1AAA111', 'BV1BBB222'], lastSentAt: 'old' };
    await writeFile(f.stateFile, JSON.stringify(old));
    const mock = startOneBotMock(t);
    const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MODE: mode };
    assert.equal(await run(['--force'], { env, now, ...io() }), 0);
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(await state(f.stateFile), old);
  }
});

test('missing shared module clearly fails with exit 2 and no state/network', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MODE: 'pdf', DSH_DIGEST_DELIVERY_MODULE: 'file:///definitely/missing/delivery.mjs' };
  const output = io();
  assert.equal(await run([], { env, now, ...output }), 2);
  assert.match(output.errors.join('\n'), /dsh-digest-delivery/);
  assert.equal(mock.requests.length, 0);
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
});

test('CLI runner keeps atomic state directory clean', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const originalEnv = process.env;
  const originalArgv = process.argv;
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now()])); }
    static now() { return now().getTime(); }
  }
  t.after(() => {
    process.env = originalEnv;
    process.argv = originalArgv;
    globalThis.Date = RealDate;
  });
  process.env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint };
  process.argv = ['/opt/dsh/node/bin/node', '/absolute/path/to/bin.mjs'];
  globalThis.Date = FixedDate;
  assert.equal(await runCli([]), 0);
  assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
  assert.deepEqual(await readdir(join(f.root, 'state')), ['state.json']);
  assert.deepEqual(mock.requests.map((request) => request.action), ['send_group_forward_msg']);
});

for (const mode of ['text', 'pdf']) {
  test(mode + ' retries transient failure without duplicating sent state', async (t) => {
    const f = await fixture();
    const action = mode === 'text' ? 'send_group_forward_msg' : 'upload_group_file';
    const mock = startOneBotMock(t, mode === 'text'
      ? { failTimes: { send_group_forward_msg: 2, send_forward_msg: 1 } }
      : { networkFailTimes: { upload_group_file: 1 } });
    const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MODE: mode };
    assert.equal(await run([], { env, now, ...io() }), 0);
    assert.equal(mock.requests.length, mode === 'text' ? 4 : 2);
    assert.deepEqual((await state(f.stateFile)).sent, ['BV1AAA111', 'BV1BBB222']);
  });
}

test('protocol failure is not retried', async (t) => {
  const f = await fixture();
  t.mock.method(globalThis, 'fetch', async () => new Response('not JSON', { status: 502 }));
  const env = { ...f.env, BILI_ONEBOT_URL: 'http://onebot.mock' };
  assert.equal(await run([], { env, now, ...io() }), 2);
  assert.equal(globalThis.fetch.mock.callCount(), 2, 'legacy forward fallback remains');
  await assert.rejects(readFile(f.stateFile), { code: 'ENOENT' });
});

test('text runner does not load the PDF adapter', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const output = io();
  const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, DSH_DIGEST_DELIVERY_MODULE: 'file:///definitely/missing.mjs' };
  assert.equal(await run(['--dry-run'], { env, now, ...output }), 0);
  assert.match(output.lines.join('\n'), /中文视频：深度测试/);
  assert.equal(mock.requests.length, 0);
});

test('pdf dry-run and validation do not retry or access the network', async (t) => {
  const f = await fixture();
  const mock = startOneBotMock(t);
  const env = { ...f.env, BILI_ONEBOT_URL: mock.endpoint, BILI_GROUP_MODE: 'pdf' };
  assert.equal(await run(['--dry-run'], { env, now, ...io() }), 0);
  assert.equal(await run([], { env: { ...env, BILI_DELIVERY_RETRIES: '-1' }, now, ...io() }), 2);
  assert.equal(mock.requests.length, 0);
});
