/**
 * Rewrites opaque Claude/gateway API error text into a clearer user-facing message.
 * Keeps the original text when no known pattern matches.
 * @param text Raw assistant/error text from Claude history or stream
 * @returns A more actionable message when recognized, otherwise the original text
 */
export function formatClaudeUserFacingErrorText(text: string): string {
  const normalized = text.trim();
  if (!normalized) {
    return text;
  }

  const accountProtection = matchAccountProtectionSchedulerError(normalized);
  if (accountProtection) {
    return accountProtection;
  }

  const invalidCredentials = matchInvalidCredentialsError(normalized);
  if (invalidCredentials) {
    return invalidCredentials;
  }

  const rateLimited = matchRateLimitError(normalized);
  if (rateLimited) {
    return rateLimited;
  }

  const genericApiError = matchGenericApiError(normalized);
  if (genericApiError) {
    return genericApiError;
  }

  return text;
}

function matchAccountProtectionSchedulerError(text: string): string | null {
  if (!/account protection scheduler is temporarily unavailable/i.test(text)) {
    return null;
  }
  return [
    "模型暂时不可用",
    "",
    "原因：模型服务暂时不可用。",
    "建议：请 1–2 分钟后重试；若持续失败，请检查模型提供商地址或 API 密钥。",
  ].join("\n");
}

function matchInvalidCredentialsError(text: string): string | null {
  if (
    !/invalid or expired credentials|incorrect api key|invalid api key|authentication_error|auth_kind=bearer/i.test(
      text,
    )
  ) {
    return null;
  }
  return [
    "模型认证失败",
    "",
    "原因：模型提供商的 API 密钥无效或已过期，或服务拒绝了认证。",
    "建议：请前往设置打开对应的模型提供商，检查 API 密钥或服务地址后重试。",
  ].join("\n");
}

function matchRateLimitError(text: string): string | null {
  if (!/\b429\b|rate limit|too many requests|quota/i.test(text)) {
    return null;
  }
  if (!/API Error|rate limit|too many requests|quota/i.test(text)) {
    return null;
  }
  return [
    "模型请求过于频繁",
    "",
    "原因：请求过于频繁或额度已用尽。",
    "建议：请稍后重试，或切换到其他可用模型或提供商。",
  ].join("\n");
}

function matchGenericApiError(text: string): string | null {
  const match = text.match(/^API Error:\s*(\d{3})\s+([\s\S]+)$/i);
  if (!match) {
    return null;
  }
  const detail = (match[2] ?? "").trim();
  if (!detail) {
    return null;
  }
  return [
    "模型请求失败",
    "",
    "建议：稍后重试；若持续失败，请检查模型提供商配置。",
  ].join("\n");
}

