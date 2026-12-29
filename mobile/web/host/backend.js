function hostErrorText(error) {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return '';
}

/** @param {any} rawError @param {string} fallback */
function buildHostError(rawError, fallback) {
  const message = hostErrorText(rawError) || fallback;
  const err = /** @type {Error & { code?: string, details?: unknown, data?: unknown }} */ (new Error(message));
  if (rawError && typeof rawError === 'object') {
    if (typeof rawError.code === 'string' && rawError.code.trim()) err.code = rawError.code.trim();
    if (rawError.details !== undefined) err.details = rawError.details;
    if (rawError.data !== undefined) err.data = rawError.data;
  }
  return err;
}

function unwrapHost(result) {
  if (result && result.ok === true) return result.value;
  throw buildHostError(result?.error, '远程服务无响应，请检查连接后重试。');
}

async function hostCall(client, method, payload = {}) {
  if (!client || typeof client.hostRpc !== 'function') {
    throw new Error('请先启动桌面端');
  }
  return unwrapHost(await client.hostRpc(method, payload));
}

function unwrapGitValue(value) {
  if (value && typeof value === 'object' && value.ok === false) {
    const rawError = value.error && typeof value.error === 'object'
      ? { ...value.error, message: hostErrorText(value.message) || hostErrorText(value.error) }
      : { message: hostErrorText(value.message || value.error), code: value.code, details: value.details, data: value.data };
    throw buildHostError(rawError, 'Git 操作失败，请重试');
  }
  return value;
}

/** @param {any} value */
function requireCommitReceipt(value) {
  const created = value?.status === 'created' || value?.status === 'committed' || value?.commitSha;
  if (value?.skipped || (!created && (value?.status || value?.ok !== true))) {
    throw new Error('无法确认提交是否成功，后续操作已停止。请刷新变更。');
  }
}

async function gitCall(client, action, cwd, payload = {}) {
  if (!client || typeof client.gitRpc !== 'function') {
    throw new Error('请先启动桌面端');
  }
  const result = await client.gitRpc(action, cwd, payload);
  if (result && result.ok === false) {
    throw buildHostError(result.error, 'Git 操作失败，请重试');
  }
  const value = unwrapGitValue(result?.value !== undefined ? result.value : result);
  if (action === 'git-commit') requireCommitReceipt(value);
  return value;
}

export { gitCall, hostCall, unwrapHost };
