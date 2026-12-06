import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, localDay } from './config.mjs';
import { InputError, DeliveryError } from './errors.mjs';
import { parseReport, buildItemText, buildDigest } from './report.mjs';
import { readState, writeStateAtomic } from './state.mjs';
import { sendMergedForward } from './onebot.mjs';
import { withRetry } from './retry.mjs';

export async function run(argv, { env = process.env, now = () => new Date(), log = console.log, errorLog = console.error } = {}) {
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
      } else {
        const preview = items.map(buildItemText).join('\n\n———\n\n');
        log('[dry-run] 将以合并转发形式发送到群 ' + config.groupId + '（' + items.length + ' 个视频）：\n\n' + preview);
      }
      return 0;
    }

    if (config.mode === 'pdf') {
      const digest = buildDigest({ items, review, day, generatedAt: now().toISOString() });
      try {
        const { sendPdf } = await import('./delivery.mjs');
        await sendPdf(config, digest);
      } catch (error) {
        // Module/config errors remain 2; shared OneBot/render delivery rejects are 1,
        // and protocol/data-class failures keep the 2 they were classified with.
        if (!(error instanceof InputError) && error.exitCode === undefined) error.exitCode = 1;
        throw error;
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
    log('[bili-group-report] 已以' + (config.mode === 'pdf' ? ' PDF 文件' : '合并转发') + '发送 ' + items.length + ' 个视频到群 ' + config.groupId + '：' + items.map((item) => item.bvid).join(','));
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
