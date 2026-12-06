export function startOneBotMock(t, {
  failActions = [],
  failTimes = {},
  networkFailTimes = {},
  unsupportedActions = [],
  unsupportedTimes = {},
} = {}) {
  const requests = [];
  const failures = new Map(Object.entries(failTimes));
  const networkFailures = new Map(Object.entries(networkFailTimes));
  const unsupported = new Map(Object.entries(unsupportedTimes));
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const action = new URL(input).pathname.slice(1);
    const payload = init.body ? JSON.parse(init.body) : {};
    const headers = Object.fromEntries(new Headers(init.headers));
    const request = { action, payload, headers };
    requests.push(request);
    const networkRemaining = networkFailures.get(action) || 0;
    if (networkRemaining > 0) {
      networkFailures.set(action, networkRemaining - 1);
      throw new TypeError('temporary network failure');
    }
    let result = { status: 'ok', retcode: 0, data: {} };
    // Explicit "this action does not exist": the ONLY class allowed to fall back.
    if (unsupportedActions.includes(action)) result = { status: 'failed', retcode: 1404, wording: 'unsupported' };
    if (failActions.includes(action)) result = { status: 'failed', retcode: 100, message: 'mock failure' };
    const unsupportedRemaining = unsupported.get(action) || 0;
    if (unsupportedRemaining > 0) {
      unsupported.set(action, unsupportedRemaining - 1);
      result = { status: 'failed', retcode: 1404, wording: 'unsupported' };
    }
    const remaining = failures.get(action) || 0;
    if (remaining > 0) {
      failures.set(action, remaining - 1);
      result = { status: 'failed', retcode: 100, message: 'temporary mock failure' };
    }
    if (action === 'get_login_info' && result.status === 'ok') result = { status: 'ok', retcode: 0, data: { user_id: 424242, nickname: 'MockBot' } };
    if (action === 'upload_group_file') {
      if (!payload.file.startsWith('base64://')) throw new Error('PDF upload must use base64://');
      request.pdf = Buffer.from(payload.file.slice('base64://'.length), 'base64');
    }
    return Response.json(result);
  });
  return { requests, endpoint: 'http://onebot.mock' };
}
