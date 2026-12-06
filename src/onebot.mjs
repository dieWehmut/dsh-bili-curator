import { DeliveryError } from './errors.mjs';
import { buildForwardNodes } from './report.mjs';

/** Statuses the shared package also treats as transient. */
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Explicit "this action does not exist" statuses: the only HTTP fallback trigger. */
const UNSUPPORTED_HTTP_STATUSES = new Set([404, 405, 501]);
/** Explicit "this action does not exist" OneBot retcode. */
const UNSUPPORTED_RETCODE = 1404;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function preview(value) {
  if (typeof value === 'string') return value.slice(0, 200);
  try { return JSON.stringify(value).slice(0, 300); } catch { return String(value).slice(0, 300); }
}

/**
 * kind: 'transient' (exit 1, retried), 'permanent' (exit 1, never retried),
 * 'unsupported' (exit 1, never retried, may fall back) or 'protocol' (exit 2, fail closed).
 */
function failure(kind, message, { cause, details } = {}) {
  const error = new DeliveryError(message, cause === undefined ? undefined : { cause });
  if (details) error.details = details;
  if (kind === 'protocol') {
    error.exitCode = 2;
    error.retryable = false;
  } else if (kind === 'unsupported') {
    error.exitCode = 1;
    error.retryable = false;
    error.unsupportedAction = true;
  } else if (kind === 'permanent') {
    error.exitCode = 1;
    error.retryable = false;
  } else {
    error.exitCode = 1;
    error.retryable = true;
  }
  return error;
}

/**
 * Strict OneBot confirmation, aligned with dsh-digest-delivery parseResponse and the
 * sibling publishers: a synchronous ok response with an integer retcode 0 and non-null
 * data. async, missing/null data and non-integer retcodes are never confirmed.
 */
export function isOneBotOk(response) {
  if (!isRecord(response)) return false;
  if (!Object.hasOwn(response, 'retcode') || !Number.isSafeInteger(response.retcode)) return false;
  if (response.retcode !== 0) return false;
  if (Object.hasOwn(response, 'status') && response.status !== 'ok') return false;
  if (!Object.hasOwn(response, 'data') || response.data === null || response.data === undefined) return false;
  return true;
}

export async function onebotPost(config, action, payload) {
  const url = new URL(config.endpoint + '/' + action);
  const headers = { 'content-type': 'application/json' };
  if (config.token) headers.authorization = 'Bearer ' + config.token;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw failure('transient', 'OneBot ' + action + ' 请求失败：' + error.message, { cause: error });
  }
  const body = await response.text();
  let result;
  try { result = JSON.parse(body); }
  catch {
    // An unparseable body cannot confirm anything: fail closed, never retry, never fall back.
    throw failure('protocol', 'OneBot ' + action + ' 返回非 JSON（HTTP ' + response.status + '）：' + body.slice(0, 200));
  }
  const problem = classify(action, response, result);
  if (problem) throw problem;
  return result;
}

function classify(action, response, result) {
  if (!response.ok) {
    const message = 'OneBot ' + action + ' 失败（HTTP ' + response.status + '）：' + preview(result);
    const details = { status: response.status };
    if (UNSUPPORTED_HTTP_STATUSES.has(response.status)) return failure('unsupported', message, { details });
    if (RETRYABLE_HTTP_STATUSES.has(response.status)) return failure('transient', message, { details });
    return failure('permanent', message, { details });
  }
  if (isOneBotOk(result)) return null;
  if (!isRecord(result)) return failure('protocol', 'OneBot ' + action + ' 返回非对象响应：' + preview(result));
  if (!Object.hasOwn(result, 'retcode') || !Number.isSafeInteger(result.retcode)) {
    return failure('protocol', 'OneBot ' + action + ' 缺少整数 retcode：' + preview(result));
  }
  if (result.retcode !== 0) {
    const message = 'OneBot ' + action + ' 失败（retcode ' + result.retcode + '）：' + preview(result);
    const details = { retcode: result.retcode };
    return result.retcode === UNSUPPORTED_RETCODE
      ? failure('unsupported', message, { details })
      : failure('transient', message, { details });
  }
  if (Object.hasOwn(result, 'status') && result.status !== 'ok') {
    return result.status === 'async'
      ? failure('protocol', 'OneBot ' + action + ' 仅被异步受理，未确认投递：' + preview(result))
      : failure('transient', 'OneBot ' + action + ' 状态异常（status ' + result.status + '）：' + preview(result));
  }
  return failure('protocol', 'OneBot ' + action + ' 成功但缺少非 null 的 data：' + preview(result));
}

export async function sendMergedForward(config, items) {
  let uin = config.nodeUin;
  if (!uin) {
    const info = await onebotPost(config, 'get_login_info', {});
    uin = String(info?.data?.user_id || '');
    if (!uin) throw failure('protocol', '无法获取机器人 QQ 号（get_login_info 失败）');
  }
  const nodes = buildForwardNodes(items, config.nodeName, uin, config.nodeCharLimit);
  const payload = { group_id: config.groupId, messages: nodes };
  try {
    await onebotPost(config, 'send_group_forward_msg', payload);
    return { nodes: nodes.length, action: 'send_group_forward_msg' };
  } catch (error) {
    // Only an explicit "action not supported" answer may fall back; an ambiguous failure
    // may follow a successful send, so it fails closed instead of risking a duplicate.
    if (!error?.unsupportedAction) throw error;
  }
  await onebotPost(config, 'send_forward_msg', payload);
  return { nodes: nodes.length, action: 'send_forward_msg' };
}
