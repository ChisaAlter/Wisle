/** @typedef {{ mediaType: string, data: string }} SubmittedImage */

/** @param {string} sessionId */
function commandListPayload(sessionId) {
  return { args: { agentId: sessionId } };
}

/**
 * @param {string} sessionId
 * @param {string} line
 * @param {readonly SubmittedImage[] | null} [images]
 */
function commandExecutePayload(sessionId, line, images = []) {
  return {
    args: {
      agentId: sessionId,
      line,
      submittedAttachments: images?.map(({ mediaType, data }) => ({ type: 'image', mediaType, data })) ?? [],
    },
  };
}

/** @param {{ name: string, description?: string, input?: { hint?: string } }[] | undefined} value */
function mapHostSlashList(value) {
  return (Array.isArray(value) ? value : []).map((command) => ({
    name: command.name,
    argumentHint: command.input?.hint || '',
    description: command.description || '',
  }));
}

/** @param {unknown} text */
function isSlashSubmitLine(text) {
  return typeof text === 'string' && text.trim().startsWith('/');
}

/**
 * @param {{ commandId: string, result?: { kind: string, text?: string } } | undefined} value
 * @param {string} line
 */
function admitCommandResult(value, line) {
  if (!value || typeof value !== 'object' || typeof value.commandId !== 'string' || !value.commandId.trim()) {
    throw new Error(`未知命令：${line}`);
  }
  if (value.result?.kind === 'error') {
    throw new Error(value.result.text || '命令执行失败，请重试。');
  }
  if (value.result?.kind !== 'success') {
    throw new Error('未能确认命令执行结果，请刷新会话后查看。');
  }
  return value;
}

export {
  admitCommandResult,
  commandExecutePayload,
  commandListPayload,
  isSlashSubmitLine,
  mapHostSlashList,
};
