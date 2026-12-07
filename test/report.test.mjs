import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseReport, buildDigest, buildItemText, buildForwardNodes } from '../src/report.mjs';
import { digestForPdf, renderCuratorPdf } from '../src/delivery.mjs';

const markdown = await readFile(new URL('./fixtures/report.md', import.meta.url), 'utf8');

test('parses ### BV sections and multiline fields; review tail stays separate', () => {
  const { items, review } = parseReport(markdown);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.bvid), ['BV1AAA111', 'BV1BBB222']);
  assert.equal(items[0].title, '中文视频：深度测试');
  assert.equal(items[0].up, '测试作者');
  assert.equal(items[0].why, '第一行摘要。\n第二行继续说明，必须保留。');
  assert.equal(items[0].comment, '这是中文点评。');
  assert.equal(items[0].url, 'https://www.bilibili.com/video/BV1AAA111');
  assert.match(review, /^## 存疑复核/);
  assert.match(review, /BV1REVIEW/);
  assert.match(review, /不能进入发送列表/);
});

test('digest has the exact shared shape and preserves Chinese and review', () => {
  const { items, review } = parseReport(markdown);
  const generatedAt = '2026-12-05T00:00:00.000Z';
  const digest = buildDigest({ items: [items[0]], review, day: '2026-12-05', generatedAt });
  assert.deepEqual(Object.keys(digest), ['title', 'source', 'generatedAt', 'items', 'review']);
  assert.deepEqual(Object.keys(digest.items[0]), ['title', 'source', 'publishedAt', 'summary', 'url']);
  assert.equal(digest.items[0].title, '中文视频：深度测试');
  assert.equal(digest.items[0].source, '测试作者');
  assert.equal(digest.items[0].publishedAt, '2026-12-05 08:00');
  assert.match(digest.items[0].summary, /第二行继续说明/);
  assert.match(digest.review, /存疑复核/);
});

test('legacy merged-forward node content and splitting survive', () => {
  const { items } = parseReport(markdown);
  const nodes = buildForwardNodes(items, 'dieKluft', '424242', 90);
  assert.ok(nodes.length > items.length, 'long Chinese text must split into several nodes');
  for (const node of nodes) {
    assert.equal(node.type, 'node');
    assert.equal(node.data.name, 'dieKluft');
    assert.equal(node.data.uin, '424242');
    assert.equal(typeof node.data.content, 'string');
    assert.ok(node.data.content.length <= 90);
    assert.equal(node.data.content.includes('base64://'), false);
  }
  const first = nodes[0].data.content;
  assert.match(first, /《中文视频：深度测试》/);
  assert.match(buildItemText(items[0]), /内容总结：第一行摘要。\n第二行继续说明/);
});


test('PDF adapter preserves review in renderable item body without mutating digest', async () => {
  const parsed = parseReport(markdown);
  const digest = buildDigest({ items: parsed.items, review: parsed.review, day: '2026-12-05', generatedAt: '2026-12-05T00:00:00.000Z' });
  const originalItems = digest.items.length;
  const adapted = digestForPdf(digest);
  assert.equal(digest.items.length, originalItems);
  assert.equal(adapted.items.length, originalItems + 1);
  assert.match(adapted.items.at(-1).body, /## 存疑复核/);
  assert.match(adapted.items.at(-1).body, /### BV1REVIEW/);
  const moduleUrl = new URL('./delivery-mock.mjs', import.meta.url).href;
  const delivery = await import(moduleUrl);
  const pdf = await renderCuratorPdf(delivery, digest);
  assert.ok(Buffer.isBuffer(pdf));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.includes(Buffer.from('存疑复核', 'utf16le').swap16()));
  assert.ok(pdf.includes(Buffer.from('BV1REVIEW', 'utf16le').swap16()));
});

test('missing publish time is never replaced by generatedAt', () => {
  const { items, review } = parseReport(markdown);
  const digest = buildDigest({ items, review, day: '2026-12-05', generatedAt: '2026-12-05T00:00:00.000Z' });
  assert.equal(digest.items[1].publishedAt, undefined);
  assert.equal(Object.hasOwn(digest.items[1], 'publishedAt'), true);
  assert.equal(digestForPdf(digest).items.at(-1).publishedAt, undefined);
});
