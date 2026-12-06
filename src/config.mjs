import { InputError } from './errors.mjs';

export function localDay(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function nonNegativeInteger(value, fallback, name) {
  const result = Number(value ?? fallback);
  if (!Number.isSafeInteger(result) || result < 0) throw new InputError(name + ' 必须是非负整数');
  return result;
}

function positiveInteger(value, fallback, name) {
  const result = Number(value ?? fallback);
  if (!Number.isSafeInteger(result) || result <= 0) throw new InputError(name + ' 必须是正整数');
  return result;
}

/** Image switches default to false; anything that is not an explicit boolean-ish value is a config error. */
function booleanFlag(value, name) {
  if (value === undefined || value === null || String(value).trim() === '') return false;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new InputError(name + ' 仅支持 true 或 false，收到：' + value);
}

export function readConfig(env = process.env, argv = []) {
  const mode = env.BILI_GROUP_MODE || 'text';
  if (!['text', 'pdf', 'image'].includes(mode)) throw new InputError('BILI_GROUP_MODE 仅支持 text、pdf 或 image，收到：' + mode);
  const groupId = positiveInteger(env.BILI_GROUP_ID, 1, 'BILI_GROUP_ID');
  const maxItems = positiveInteger(env.BILI_GROUP_MAX, 8, 'BILI_GROUP_MAX');
  const nodeCharLimit = positiveInteger(env.BILI_NODE_CHAR_LIMIT, 1800, 'BILI_NODE_CHAR_LIMIT');
  const deliveryRetries = nonNegativeInteger(env.BILI_DELIVERY_RETRIES, 2, 'BILI_DELIVERY_RETRIES');
  const retryDelayMs = nonNegativeInteger(env.BILI_RETRY_DELAY_MS, 200, 'BILI_RETRY_DELAY_MS');
  let endpoint;
  try { endpoint = new URL(env.BILI_ONEBOT_URL || 'http://127.0.0.1:3000'); }
  catch { throw new InputError('BILI_ONEBOT_URL 不是有效 URL'); }
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new InputError('BILI_ONEBOT_URL 仅支持 HTTP(S)');

  const args = new Set(argv);
  const unknown = argv.filter((arg) => !['--dry-run', '--force'].includes(arg));
  if (unknown.length) throw new InputError('未知参数：' + unknown.join(', ') + '；仅支持 --dry-run 和 --force');
  return {
    dutyHome: env.BILI_DUTY_HOME || '/root/.dsh/bili-duty',
    stateFile: env.BILI_GROUP_STATE || '/root/.dsh/state/bili-group-report/state.json',
    groupId,
    endpoint: endpoint.toString().replace(/\/$/, ''),
    token: env.BILI_ONEBOT_TOKEN || env.ONEBOT_ACCESS_TOKEN || undefined,
    maxItems,
    nodeName: env.BILI_NODE_NAME || 'dieKluft',
    nodeUin: env.BILI_NODE_UIN || '',
    nodeCharLimit,
    deliveryRetries,
    retryDelayMs,
    mode,
    imageWithText: booleanFlag(env.BILI_IMAGE_WITH_TEXT, 'BILI_IMAGE_WITH_TEXT'),
    imageTextAttached: booleanFlag(env.BILI_IMAGE_TEXT_ATTACHED, 'BILI_IMAGE_TEXT_ATTACHED'),
    dryRun: args.has('--dry-run'),
    force: args.has('--force'),
    deliveryModule: env.DSH_DIGEST_DELIVERY_MODULE || 'dsh-digest-delivery',
  };
}
