'use strict';

/** @param {unknown} error */
function errorCode(error) {
  return error && typeof error === 'object' && 'code' in error && error.code != null && error.code !== ''
    ? String(error.code) : '';
}

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} error */
function normalizeDownloadError(error) {
  if (!(error instanceof Error)) return error;
  const message = error.message;
  let next;
  const timeout = /^下载超时（(.+) 分钟）$/.exec(message);
  if (timeout) {
    next = { message: '下载超时，请检查网络后重试。', detail: `${timeout[1]} min` };
  } else if (message.startsWith('下载连接中断：')) {
    next = { message: '下载连接中断，请检查网络后重试。', detail: message.slice('下载连接中断：'.length) };
  } else if (message === '下载连接中断（服务器提前断开）') {
    next = { message: '下载连接中断，请重试。' };
  } else if (/^下载失败（HTTP \d+）$/.test(message)) {
    next = { message: '下载失败，请稍后重试。', detail: /^下载失败（(.+)）$/.exec(message)?.[1] };
  } else if (message === '下载续传响应与原文件不一致') {
    next = { message: '下载续传内容与原文件不一致，请重新下载。' };
  } else if (message === '下载服务器返回了压缩的安装包传输') {
    next = { message: '下载数据异常，无法继续更新，请切换下载线路后重试。' };
  } else if (message === '下载响应超出声明的文件大小') {
    next = { message: '下载文件大小异常，已停止下载，请重新下载。' };
  } else if (message.startsWith('下载不完整（') && message.endsWith('字节），已删除未完成文件')) {
    const raw = /^下载不完整（(.+) 字节），已删除未完成文件$/.exec(message);
    if (raw) next = { message: '下载不完整，已删除未完成文件，请重新下载。', detail: `${raw[1]} bytes` };
  }
  if (!next) return error;
  error.message = next.message;
  if (next.detail !== undefined) Object.assign(error, { detail: next.detail });
  return error;
}

module.exports = { errorCode, errorMessage, normalizeDownloadError };
