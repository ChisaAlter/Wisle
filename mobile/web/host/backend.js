function hostErrorText(error) {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return '';
}

function unwrapHost(result) {
  if (result && result.ok === true) return result.value;
  const message = hostErrorText(result?.error) || '远程服务无响应';
  throw new Error(message);
}

async function hostCall(client, method, payload = {}) {
  if (!client || typeof client.hostRpc !== 'function') {
    throw new Error('桌面端未启动');
  }
  return unwrapHost(await client.hostRpc(method, payload));
}

function unwrapGitValue(value) {
  if (value && typeof value === 'object' && value.ok === false) {
    throw new Error(hostErrorText(value.message || value.error) || 'Git 操作失败');
  }
  return value;
}

/** @param {any} value */
function requireCommitReceipt(value) {
  const created = value?.status === 'created' || value?.status === 'committed' || value?.commitSha;
  if (value?.skipped || (!created && (value?.status || value?.ok !== true))) {
    throw new Error('没有收到提交成功的回执，后续操作已停止。请刷新变更。');
  }
}

async function gitCall(client, action, cwd, payload = {}) {
  if (!client || typeof client.gitRpc !== 'function') {
    throw new Error('桌面端未启动');
  }
  const result = await client.gitRpc(action, cwd, payload);
  if (result && result.ok === false) {
    throw new Error(hostErrorText(result.error) || 'Git 操作失败');
  }
  const value = unwrapGitValue(result?.value !== undefined ? result.value : result);
  if (action === 'git-commit') requireCommitReceipt(value);
  return value;
}

export { gitCall, hostCall, unwrapHost };
