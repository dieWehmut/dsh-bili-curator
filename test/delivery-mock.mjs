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

export async function deliverDigest(digest, options) {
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
