import { DeliveryError } from './errors.mjs';
import { buildForwardNodes } from './report.mjs';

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
    const failure = new DeliveryError('OneBot ' + action + ' 请求失败：' + error.message, { cause: error });
    failure.exitCode = 1;
    throw failure;
  }
  const body = await response.text();
  let result;
  try { result = JSON.parse(body); }
  catch {
    const error = new DeliveryError('OneBot ' + action + ' 返回非 JSON（HTTP ' + response.status + '）：' + body.slice(0, 200));
    error.exitCode = 2;
    throw error;
  }
  if (!response.ok || !isOneBotOk(result)) {
    const error = new DeliveryError('OneBot ' + action + ' 失败（HTTP ' + response.status + '）：' + JSON.stringify(result).slice(0, 300));
    error.exitCode = 1;
    throw error;
  }
  return result;
}

export function isOneBotOk(response) {
  return Boolean(response && response.status === 'ok' && (response.retcode === undefined || response.retcode === 0));
}

export async function sendMergedForward(config, items) {
  let uin = config.nodeUin;
  if (!uin) {
    const info = await onebotPost(config, 'get_login_info', {});
    uin = String(info?.data?.user_id || '');
    if (!uin) {
      const error = new DeliveryError('无法获取机器人 QQ 号（get_login_info 失败）');
      error.exitCode = 2;
      throw error;
    }
  }
  const nodes = buildForwardNodes(items, config.nodeName, uin, config.nodeCharLimit);
  let sent = false;
  try {
    await onebotPost(config, 'send_group_forward_msg', { group_id: config.groupId, messages: nodes });
    sent = true;
  } catch (error) {
  }
  if (!sent) await onebotPost(config, 'send_forward_msg', { group_id: config.groupId, messages: nodes });
  return { nodes: nodes.length };
}
