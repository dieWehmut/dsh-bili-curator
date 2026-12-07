import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, localDay } from './config.mjs';
import { InputError, DeliveryError } from './errors.mjs';
import { parseReport, buildItemText, buildDigest, resolveCover } from './report.mjs';
import { downloadCover, coverFilename } from './cover.mjs';
import { readState, writeStateAtomic } from './state.mjs';
import { sendMergedForward } from './onebot.mjs';
import { withRetry } from './retry.mjs';

export async function run(argv, { env = process.env, now = () => new Date(), log = console.log, errorLog = console.error, lookup } = {}) {
  let config;
  try { config = readConfig(env, argv); }
  catch (error) { errorLog('[bili-group-report] ' + error.message); return 2; }

  try {
    const day = localDay(now());
    const reportPath = join(config.dutyHome, 'out', day + '.md');
    let markdown;
    try { markdown = await readFile(reportPath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    const { items: all, review } = parseReport(markdown);
    if (!all.length) return 0;

    const state = await readState(config.stateFile);
    if (state.date !== day) {
      state.date = day;
      state.sent = [];
      state.lastSentAt = null;
    }
    const sent = new Set(state.sent);
    const items = (config.force ? all : all.filter((item) => !sent.has(item.bvid))).slice(0, config.maxItems);
    if (!items.length) return 0;

    if (config.dryRun) {
      if (config.mode === 'pdf') {
        // Generation/formatting is local. No OneBot calls and no state writes.
        const { loadDelivery } = await import('./delivery.mjs');
        const delivery = await loadDelivery(config.deliveryModule);
        const digest = buildDigest({ items, review, day, generatedAt: now().toISOString() });
        const { renderCuratorPdf } = await import('./delivery.mjs');
        let pdf;
        try {
          pdf = await renderCuratorPdf(delivery, digest);
        } catch (error) {
          // Keep an already classified exit code (protocol failures stay 2).
          if (!(error instanceof InputError) && error.exitCode === undefined) error.exitCode = 1;
          throw error;
        }
        log('[dry-run] 将上传 PDF 到群 ' + config.groupId + '（' + items.length + ' 个视频，' + pdf.length + ' 字节）；不会联网或写状态。');
        const text = await delivery.formatDigestText(digest);
        if (text) log(String(text));
      } else if (config.mode === 'image') {
        // Image dry-run stays offline: no cover download, no OneBot call, no state write.
        const cover = resolveCover(items);
        log('[dry-run] 将以图片形式发送到群 ' + config.groupId + '（' + items.length + ' 个视频；封面：' + (cover || '报告未提供，发送时将退回合并转发') + '）；不会联网或写状态。');
        log(items.map(buildItemText).join('\n\n———\n\n'));
      } else {
        const preview = items.map(buildItemText).join('\n\n———\n\n');
        log('[dry-run] 将以合并转发形式发送到群 ' + config.groupId + '（' + items.length + ' 个视频）：\n\n' + preview);
      }
      return 0;
    }

    let deliveredAs = '合并转发';
    if (config.mode === 'pdf') {
      const digest = buildDigest({ items, review, day, generatedAt: now().toISOString() });
      try {
        const { sendPdf } = await import('./delivery.mjs');
        await sendPdf(config, digest);
        deliveredAs = ' PDF 文件';
      } catch (error) {
        // Module/config errors remain 2; shared OneBot/render delivery rejects are 1,
        // and protocol/data-class failures keep the 2 they were classified with.
        if (!(error instanceof InputError) && error.exitCode === undefined) error.exitCode = 1;
        throw error;
      }
    } else if (config.mode === 'image') {
      const digest = buildDigest({ items, review, day, generatedAt: now().toISOString() });
      // Exactly one cover, taken from the first item that has one.
      const cover = resolveCover(items);
      const downloaded = cover ? await downloadCover(cover, { errorLog, lookup }) : null;
      if (downloaded) {
        try {
          const { sendImage } = await import('./delivery.mjs');
          await sendImage(config, digest, { image: downloaded.buffer, filename: coverFilename(downloaded.format) });
          deliveredAs = '图片';
        } catch (error) {
          // Same classification as PDF. A failed image delivery is a real failure and never a
          // silent text fallback: with separate text the first message may already be on the wire.
          if (!(error instanceof InputError) && error.exitCode === undefined) error.exitCode = 1;
          throw error;
        }
      } else {
        // No usable image: fall back to the unchanged text path and say why.
        errorLog('[bili-group-report] 图片模式退回 text：' + (cover ? '封面下载失败（' + cover + '）' : '报告未提供可用封面'));
        await withRetry(() => sendMergedForward(config, items), {
          retries: config.deliveryRetries,
          delayMs: config.retryDelayMs,
        });
      }
    } else {
      await withRetry(() => sendMergedForward(config, items), {
        retries: config.deliveryRetries,
        delayMs: config.retryDelayMs,
      });
    }

    // Legacy gate: --force bypasses dedup but deliberately never writes state.
    if (!config.force) {
      state.sent = [...new Set([...state.sent, ...items.map((item) => item.bvid)])];
      state.lastSentAt = now().toISOString();
      await writeStateAtomic(config.stateFile, state);
    }
    log('[bili-group-report] 已以' + deliveredAs + '发送 ' + items.length + ' 个视频到群 ' + config.groupId + '：' + items.map((item) => item.bvid).join(','));
    return 0;
  } catch (error) {
    errorLog('[bili-group-report] ' + (error.message || error));
    if (error instanceof DeliveryError) return error.exitCode === 1 ? 1 : 2;
    if (error instanceof InputError) return 2;
    return error.exitCode === 1 ? 1 : 2;
  }
}

export async function runCli(argv) {
  return run(argv);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await runCli(process.argv.slice(2));
}
