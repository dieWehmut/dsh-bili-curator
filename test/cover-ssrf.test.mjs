import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_COVER_REDIRECTS, blockedAddress, downloadCover } from '../src/cover.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const START = 'http://cdn.example.com/a.png';

const image = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
const redirect = (location, status = 302) => new Response(null, { status, headers: { location } });
const record = (address, family = 4) => ({ address, family });
const publicLookup = async () => [record('93.184.216.34')];

/**
 * One downloadCover call with a recording fetch and lookup. Nothing here touches the
 * network or a real resolver, so every assertion below is about the guard alone.
 */
async function attempt(url, { lookup = publicLookup, fetch: fetchImpl = async () => image() } = {}) {
  const errors = [];
  const fetches = [];
  const lookups = [];
  const result = await downloadCover(url, {
    errorLog: (line) => errors.push(line),
    lookup: async (hostname, options) => { lookups.push({ hostname, options }); return lookup(hostname, options); },
    fetch: async (target, init) => { fetches.push({ target, init }); return fetchImpl(target, init); },
  });
  return { result, errors, fetches, lookups };
}

const DENIED = [
  // IPv4: 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24,
  // 192.88.99/24, 192.168/16, 198.18/15, 198.51.100/24, 203.0.113/24, 224/4, 240/4
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.254', '100.64.0.1', '100.127.255.254',
  '127.0.0.1', '127.1.2.3', '169.254.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.254',
  '192.0.0.1', '192.0.2.5', '192.88.99.1', '192.168.0.1', '192.168.255.254',
  '198.18.0.1', '198.19.255.254', '198.51.100.7', '203.0.113.9',
  '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  // IPv6: ::/128, ::1/128, ::ffff:0:0/96, ::/96, 64:ff9b::/96, 2002::/16, fc00::/7,
  // fe80::/10, fec0::/10, ff00::/8, 2001:db8::/32, 100::/64
  '::', '::1', '::0.0.0.2', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1',
  '::ffff:192.168.1.1', '64:ff9b::127.0.0.1', '64:ff9b::169.254.169.254',
  '2002:7f00:1::1', '2002:a9fe:a9fe::1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1',
  'febf:ffff::1', 'fec0::1', 'ff02::1', '2001:db8::1', '100::1', 'fe80::1%eth0',
  // The bracketed shape WHATWG hands over as hostname
  '[::1]', '[fe80::1]', '[::ffff:169.254.169.254]', '[2001:db8::1]',
];

const ALLOWED = [
  '172.32.0.1', '93.184.216.34', '1.1.1.1', '::ffff:8.8.8.8', '2606:4700:4700::1111',
  '8.8.8.8', '172.15.255.255', '100.128.0.1', '192.0.1.1', '198.20.0.1',
  '64:ff9b::8.8.8.8', '2002:5db8:d822::1', '2001:4860:4860::8888', '2606:4700::6810:84c5',
];

test('blockedAddress refuses every private, loopback, link-local and metadata address', () => {
  const missed = DENIED.filter((address) => {
    const reason = blockedAddress(address);
    return typeof reason !== 'string' || reason.length === 0;
  });
  assert.deepEqual(missed, []);
  assert.ok(DENIED.length >= 30, 'the deny table covers at least 30 addresses');
});

test('blockedAddress leaves public addresses and hostnames alone', () => {
  const wrong = ALLOWED.filter((address) => blockedAddress(address) !== null);
  assert.deepEqual(wrong, []);
  for (const hostname of ['cover.example.com', 'example.com', 'localhost', 'cover.mock', 'cdn.example.com']) {
    assert.equal(blockedAddress(hostname), null, hostname + ' is judged after DNS, not as a literal');
  }
});

test('an IPv4 embedded in IPv6 is judged by the embedded address', () => {
  assert.match(blockedAddress('::ffff:169.254.169.254'), /映射的 169\.254\.0\.0\/16/);
  assert.match(blockedAddress('64:ff9b::127.0.0.1'), /NAT64 映射的 127\.0\.0\.0\/8/);
  assert.match(blockedAddress('2002:7f00:1::1'), /6to4 映射的 127\.0\.0\.0\/8/);
  assert.equal(blockedAddress('::ffff:8.8.8.8'), null);
  assert.equal(blockedAddress('64:ff9b::8.8.8.8'), null);
  assert.equal(blockedAddress('2002:5db8:d822::1'), null);
});

test('a literal private or obfuscated host is refused without opening a connection', async () => {
  const literals = [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/a.png',
    'http://2130706433/a.png',
    'http://0177.0.0.1/a.png',
    'http://0x7f.1/a.png',
    'http://127.1/a.png',
    'http://example.com@127.0.0.1/a.png',
    'http://10.0.0.1/a.png',
    'http://192.168.1.1:8080/a.png',
    'http://0.0.0.0/a.png',
    'http://100.64.0.1/a.png',
    'https://172.16.9.9/a.png',
  ];
  for (const url of literals) {
    const { result, errors, fetches, lookups } = await attempt(url);
    assert.equal(result, null, url);
    assert.equal(fetches.length, 0, url + ' must not reach fetch');
    assert.equal(lookups.length, 0, url + ' is a literal, so no resolver is asked');
    assert.equal(errors.length, 1, url);
    assert.match(errors[0], /拒绝私网\/元数据地址/, url);
  }
});

test('a bracketed IPv6 literal in the cover URL is refused before any request', async () => {
  // The pre-existing token regex stops at ']', so these arrive as an unusable URL and are
  // refused there; what matters is that nothing is resolved and nothing is requested.
  for (const url of ['http://[::1]/a.png', 'http://[fe80::1]/a.png', 'http://[::ffff:169.254.169.254]/a.png']) {
    const { result, errors, fetches, lookups } = await attempt(url);
    assert.equal(result, null, url);
    assert.equal(fetches.length, 0, url);
    assert.equal(lookups.length, 0, url);
    assert.equal(errors.length, 1, url);
  }
});

test('a non-HTTP scheme is refused without opening a connection', async () => {
  const schemes = [
    'file:///etc/passwd',
    'data:image/png;base64,iVBORw0KGgo=',
    'ftp://cdn.example.com/a.png',
    'javascript:alert(1)',
    'gopher://127.0.0.1/_x',
  ];
  for (const url of schemes) {
    const { result, errors, fetches, lookups } = await attempt(url);
    assert.equal(result, null, url);
    assert.equal(fetches.length, 0, url + ' must not reach fetch');
    assert.equal(lookups.length, 0, url);
    assert.equal(errors.length, 1, url);
    assert.match(errors[0], /封面 URL 无效或不是 HTTP\(S\)/, url);
  }
});

test('a hostname resolving to a private address is refused before any request', async () => {
  const answers = [
    [record('10.0.0.5')],
    [record('169.254.169.254')],
    [record('93.184.216.34'), record('10.0.0.5')],
    [record('10.0.0.5'), record('93.184.216.34')],
    [record('::1', 6)],
    ['10.0.0.9'],
  ];
  for (const answer of answers) {
    const { result, errors, fetches, lookups } = await attempt(START, { lookup: async () => answer });
    assert.equal(result, null, JSON.stringify(answer));
    assert.equal(fetches.length, 0, JSON.stringify(answer) + ' must not reach fetch');
    assert.equal(lookups.length, 1);
    assert.equal(lookups[0].hostname, 'cdn.example.com');
    assert.deepEqual(lookups[0].options, { all: true }, 'every record must be asked for');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /拒绝私网\/元数据地址：DNS 解析到 /, JSON.stringify(answer));
  }
});

test('an all-public DNS answer downloads normally', async () => {
  const { result, errors, fetches, lookups } = await attempt(START, {
    lookup: async () => [record('93.184.216.34'), record('2606:4700:4700::1111', 6)],
  });
  assert.ok(result);
  assert.equal(result.format, 'png');
  assert.equal(result.contentType, 'image/png');
  assert.equal(result.url, START);
  assert.deepEqual(result.buffer, PNG);
  assert.equal(errors.length, 0);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].target, START);
  assert.equal(fetches[0].init.method, 'GET');
  assert.equal(fetches[0].init.redirect, 'manual', 'redirects are followed by hand');
  assert.ok(fetches[0].init.signal instanceof AbortSignal);
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].options, { all: true });
});

test('a DNS failure is a recoverable null with a warning, never a throw', async () => {
  const { result, errors, fetches } = await attempt(START, {
    lookup: async () => { throw new Error('getaddrinfo ENOTFOUND cdn.example.com'); },
  });
  assert.equal(result, null);
  assert.equal(fetches.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /DNS 解析失败：getaddrinfo ENOTFOUND cdn\.example\.com/);

  const empty = await attempt(START, { lookup: async () => [] });
  assert.equal(empty.result, null);
  assert.equal(empty.fetches.length, 0);
  assert.match(empty.errors[0], /DNS 未返回任何地址/);
});

test('a redirect into link-local metadata is refused after exactly one request', async () => {
  const { result, errors, fetches } = await attempt(START, {
    fetch: async () => redirect('http://169.254.169.254/latest/meta-data/'),
  });
  assert.equal(result, null);
  assert.equal(fetches.length, 1, 'the metadata host is never requested');
  assert.match(errors.at(-1), /拒绝私网\/元数据地址：169\.254\.0\.0\/16/);
});

test('each hop is judged again: a public first hop cannot launder a private second host', async () => {
  const { result, errors, fetches, lookups } = await attempt(START, {
    lookup: async (hostname) => (hostname === 'cdn.example.com' ? [record('93.184.216.34')] : [record('10.1.2.3')]),
    fetch: async () => redirect('http://intranet.example.com/a.png'),
  });
  assert.equal(result, null);
  assert.equal(fetches.length, 1);
  assert.deepEqual(lookups.map((entry) => entry.hostname), ['cdn.example.com', 'intranet.example.com']);
  assert.match(errors.at(-1), /拒绝私网\/元数据地址：DNS 解析到 10\.1\.2\.3/);
});

test('a redirect to a non-HTTP target is refused', async () => {
  for (const location of ['file:///etc/passwd', 'data:image/png;base64,iVBORw0KGgo=', 'ftp://cdn.example.com/a.png']) {
    const { result, errors, fetches } = await attempt(START, { fetch: async () => redirect(location) });
    assert.equal(result, null, location);
    assert.equal(fetches.length, 1, location + ' must not be requested');
    assert.match(errors.at(-1), /重定向目标不是 HTTP\(S\)/, location);
  }
});

test('a legitimate public redirect is followed and still yields the image', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { result, errors, fetches } = await attempt(START, {
      fetch: async (target) => (target === START ? redirect('/final.png', status) : image()),
    });
    assert.ok(result, 'status ' + status + ' must be followed');
    assert.equal(result.format, 'png');
    assert.equal(result.url, START);
    assert.equal(errors.length, 0);
    assert.equal(fetches.length, 2);
    assert.equal(fetches[1].target, 'http://cdn.example.com/final.png');
  }

  const cross = await attempt(START, { fetch: async (target) => (target === START ? redirect('http://img.example.com/final.png') : image()) });
  assert.equal(cross.result?.format, 'png');
  assert.equal(cross.fetches.length, 2);
  assert.deepEqual(cross.lookups.map((entry) => entry.hostname), ['cdn.example.com', 'img.example.com']);
  assert.equal(cross.errors.length, 0);
});

test('more than three redirect hops is refused; exactly three still downloads', async () => {
  assert.equal(MAX_COVER_REDIRECTS, 3);

  let hop = 0;
  const tooMany = await attempt(START, { fetch: async () => redirect('http://cdn.example.com/hop' + (++hop) + '.png') });
  assert.equal(tooMany.result, null);
  assert.equal(tooMany.fetches.length, 4);
  assert.match(tooMany.errors.at(-1), /重定向超过 3 跳上限/);

  let n = 0;
  const exact = await attempt(START, {
    fetch: async () => (++n <= MAX_COVER_REDIRECTS ? redirect('http://cdn.example.com/hop' + n + '.png') : image()),
  });
  assert.equal(exact.result?.format, 'png');
  assert.equal(exact.fetches.length, 4);
  assert.equal(exact.errors.length, 0);
});

test('a redirect status without Location stays a plain HTTP failure', async () => {
  const { result, errors, fetches } = await attempt(START, { fetch: async () => new Response(null, { status: 302 }) });
  assert.equal(result, null);
  assert.equal(fetches.length, 1);
  assert.match(errors.at(-1), /下载失败：HTTP 302/);
});

test('the guard does not relax the downstream image checks', async () => {
  const { result, errors, fetches } = await attempt(START, {
    fetch: async () => new Response(PNG, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(result, null);
  assert.equal(fetches.length, 1);
  assert.match(errors.at(-1), /content-type 不是 image\/\*/);
});

test('a cancellation while the host is resolving throws instead of returning null', async () => {
  const controller = new AbortController();
  let started;
  const reached = new Promise((resolve) => { started = resolve; });
  const fetches = [];
  const pending = downloadCover(START, {
    errorLog: () => {},
    lookup: async () => { started(); return new Promise(() => {}); },
    fetch: async (target) => { fetches.push(target); return image(); },
    signal: controller.signal,
  });
  await reached;
  controller.abort(new Error('cancelled by caller'));
  await assert.rejects(pending, /cancelled by caller/);
  assert.equal(fetches.length, 0);
});

test('an already-aborted signal throws before any DNS or request', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already gone'));
  let lookups = 0;
  let fetches = 0;
  await assert.rejects(downloadCover(START, {
    errorLog: () => {},
    lookup: async () => { lookups += 1; return [record('93.184.216.34')]; },
    fetch: async () => { fetches += 1; return image(); },
    signal: controller.signal,
  }), /already gone/);
  assert.equal(lookups, 0);
  assert.equal(fetches, 0);
});
