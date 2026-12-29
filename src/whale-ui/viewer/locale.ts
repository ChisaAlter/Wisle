export type WhaleLocale = 'zh' | 'en';

const messages = {
  en: {
    fallbackErrorTitle: 'Something went wrong while displaying this content',
    fallbackTitle: 'Unable to display this view completely',
    fallbackWithDiagnostics: 'Showing a readable excerpt below. Expand diagnostics for details.',
    fallbackWithoutDiagnostics: 'Showing a readable excerpt below.',
    diagnosticsTitle: 'Interface diagnostics',
    diagnosticCount: (count: number) => `${count} diagnostics`,
    incompleteInput: 'The completed program contains an incomplete statement.',
    unresolvedReference: (names: string) => `Undefined references: ${names}.`,
    unsupportedBusinessProvider: 'This interface has no business-tool provider. Obtain data using session tools first.',
    unsupportedViewerAction: (action: string) => `Action "${action}" is not supported.`,
    renderingEngineStartFailed: (name: string) => `The ${name} rendering engine could not start.`,
    renderingEngineRegistrationFailed: (name: string) => `The ${name} rendering engine did not register.`,
    unsupportedAction: (action: string) => `Action "${action}" is not supported.`,
    offlineAssistant: 'Sending messages to the assistant is unavailable offline.',
    invalidActionResponse: 'Whale UI action response is invalid.',
    onlyHttpLinks: 'Only HTTP(S) links can be opened.',
    invalidAssetResponse: 'Whale UI asset response is invalid.',
    emptyAsset: (name: string) => `Whale UI asset ${name} is empty.`,
    unavailableResource: 'Requested resource is unavailable.',
    invalidResourceResponse: 'Whale UI resource response is invalid.',
  },
  zh: {
    fallbackErrorTitle: '显示此内容时遇到问题',
    fallbackTitle: '无法完整显示此视图',
    fallbackWithDiagnostics: '以下为原始内容摘录，可展开下方诊断查看详情。',
    fallbackWithoutDiagnostics: '以下为原始内容摘录。',
    diagnosticsTitle: '界面诊断',
    diagnosticCount: (count: number) => `${count} 项诊断`,
    incompleteInput: '程序不完整，缺少语句。',
    unresolvedReference: (names: string) => `未定义的引用：${names}。`,
    unsupportedBusinessProvider: '此界面不支持直接调用业务工具，请先通过会话工具获取数据。',
    unsupportedViewerAction: (action: string) => `不支持操作“${action}”。`,
    renderingEngineStartFailed: (name: string) => `${name} 渲染引擎无法启动。`,
    renderingEngineRegistrationFailed: (name: string) => `${name} 渲染引擎未能注册。`,
    unsupportedAction: (action: string) => `不支持操作“${action}”。`,
    offlineAssistant: '离线时无法向助手发送消息。',
    invalidActionResponse: 'Whale UI 操作响应无效。',
    onlyHttpLinks: '只能打开 HTTP(S) 链接。',
    invalidAssetResponse: 'Whale UI 资源响应无效。',
    emptyAsset: (name: string) => `Whale UI 资源 ${name} 为空。`,
    unavailableResource: '请求的资源不可用。',
    invalidResourceResponse: 'Whale UI 资源响应无效。',
  },
} as const;

export function whaleMessages(locale: WhaleLocale) {
  return messages[locale];
}
