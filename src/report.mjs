const FIELD_ALIASES = {
  title: ['标题', '题目', '视频标题'],
  up: ['UP主', 'UP'],
  tier: ['档位'],
  url: ['链接', '视频链接', '地址'],
  publishedAt: ['发布时间', '发布于', '日期'],
  why: ['为什么值得', '推荐理由', '为什么'],
  comment: ['我的一句话', '一句话'],
  cover: ['封面链接', '封面图', '封面', 'cover', 'pic', '图片'],
};

/** Image mode resolves its single cover in src/cover.mjs; re-exported for convenience. */
export { resolveCover } from './cover.mjs';

export function cleanText(value) {
  return String(value || '')
    .replace(/\*\*/g, '')
    .replace(/^[-*]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function fieldPattern(names) {
  return names.map((name) => name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|');
}

function parseFields(lines) {
  const fields = new Map();
  let current = null;
  const names = fieldPattern(Object.values(FIELD_ALIASES).flat());
  const start = new RegExp('^\\s*(?:[-*]\\s*)?\\*{0,2}(' + names + ')\\*{0,2}\\s*[：:]\\s*(.*)$', 'i');

  for (const raw of lines) {
    const match = raw.match(start);
    if (match) {
      const supplied = match[1];
      current = Object.entries(FIELD_ALIASES).find(([, aliases]) => aliases.some((name) => name.toLowerCase() === supplied.toLowerCase()))?.[0] || null;
      if (current && !fields.has(current)) fields.set(current, []);
      if (current) fields.get(current).push(match[2].trim());
      continue;
    }
    if (current) {
      // Markdown metadata separators and headings terminate a multiline value.
      if (/^\s*(?:#{1,6}\s|[-*_]{3,}\s*$)/.test(raw)) {
        current = null;
        continue;
      }
      fields.get(current).push(raw.replace(/^\s+/, '').trimEnd());
    }
  }

  return Object.fromEntries([...fields].map(([key, values]) => [key, values.join('\n').trim()]));
}

/** Split videos and preserve every non-video review line separately. */
export function parseReport(markdown) {
  const lines = String(markdown).split(/\r?\n/);
  const sections = [];
  const reviewLines = [];
  let current = null;
  let inReview = false;

  for (const line of lines) {
    // Once review starts, every later line (including ### BV headings) is tail data.
    if (inReview) {
      reviewLines.push(line);
      continue;
    }
    if (/^##\s+/.test(line) && !/^###\s+/.test(line)) {
      if (current) sections.push(current);
      current = null;
      inReview = true;
      reviewLines.push(line);
      continue;
    }
    const match = line.match(/^###\s+(BV[0-9A-Za-z]+)\s*$/);
    if (match) {
      if (current) sections.push(current);
      current = { bvid: match[1], lines: [] };
      inReview = false;
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) sections.push(current);

  const items = sections.map((section) => {
    const fields = parseFields(section.lines);
    const fallbackTitle = section.lines.map(cleanText).find((text) => text && !/^(?:UP|UP主|链接|播放|时长|档位|为什么|一句话|推荐|封面链接|封面图|封面|cover|pic|图片)\*{0,2}\s*[：:]/i.test(text)) || '';
    return {
      bvid: section.bvid,
      title: cleanText(fields.title || fallbackTitle).slice(0, 60),
      tier: (cleanText(fields.tier).match(/^(?:值得看|可以看|不值当)/) || [''])[0],
      up: cleanText(fields.up),
      why: (fields.why || '').trim(),
      comment: (fields.comment || '').trim(),
      publishedAt: cleanText(fields.publishedAt),
      // Optional cover URL for image mode; resolveCover decides whether it is usable.
      cover: cleanText(fields.cover),
      // Legacy text behavior: never trust a report-provided URL, derive it from BV.
      url: 'https://www.bilibili.com/video/' + section.bvid,
    };
  });

  return { items, review: reviewLines.join('\n').trim() };
}

export function buildItemText(item) {
  const lines = ['《' + item.title + '》', item.url];
  if (item.up) lines.push('UP：' + item.up);
  if (item.tier) lines.push('档位：' + item.tier);
  lines.push('');
  if (item.why) lines.push('内容总结：' + item.why);
  if (item.comment) lines.push('一句话：' + item.comment);
  return lines.join('\n');
}

/** Keep the legacy node splitting semantics, including newline-boundary preference. */
export function splitByLimit(text, limit) {
  if (!limit || text.length <= limit) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

export function buildForwardNodes(items, nodeName, nodeUin, charLimit) {
  const nodes = [];
  for (const item of items) {
    for (const chunk of splitByLimit(buildItemText(item), charLimit)) {
      nodes.push({ type: 'node', data: { name: nodeName, uin: nodeUin, content: chunk } });
    }
  }
  return nodes;
}

export function buildDigest({ items, review, day, generatedAt }) {
  return {
    title: 'B站日报 ' + day,
    source: 'BILI_DUTY_HOME',
    generatedAt,
    items: items.map((item) => ({
      title: item.title,
      source: item.up || item.bvid,
      publishedAt: item.publishedAt || generatedAt,
      summary: [
        item.bvid,
        item.tier ? '档位：' + item.tier : '',
        item.why ? '内容总结：' + item.why : '',
        item.comment ? '一句话：' + item.comment : '',
      ].filter(Boolean).join('\n'),
      url: item.url,
    })),
    review,
  };
}
