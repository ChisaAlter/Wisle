// dsh-remote — SSH/SFTP error classification → actionable hints.
// Pure function so it is unit-testable and reused by tools, slash commands,
// the test-connect route and the settings UI.

/** Classify an error thrown by the ssh pool / sftp wrapper.
 * @returns {{ category: 'auth'|'network'|'hostkey'|'timeout'|'sftp'|'credentials'|'other', hint: string, raw: string }}
 */
export function classifyError(err, opts = {}) {
  const msg = String((err && err.message) || err || '')
  const { host, port } = opts
  const where = host ? `（${host}:${port || 22}）` : ''

  if (/host key/i.test(msg) && /(change|mismatch|fingerprint|verify|unknown host)/i.test(msg)) {
    return {
      category: 'hostkey',
      hint: `主机指纹校验失败${where}：可能遭遇中间人攻击，或该主机重装或更换过密钥。确认无异常后，请在远程工作区设置中移除旧指纹并重新信任。`,
      raw: msg,
    }
  }
  if (/permission denied|all configured authentication methods failed|authentication failed/i.test(msg)) {
    return {
      category: 'auth',
      hint: `认证失败${where}：请检查用户名、密码、私钥路径及私钥口令；若服务器要求动态口令或二次验证，请开启交互式认证。`,
      raw: msg,
    }
  }
  if (/no credentials/i.test(msg)) {
    return {
      category: 'credentials',
      hint: '缺少认证凭据：请填写密码或私钥路径，或为该机器启用 SSH Agent。',
      raw: msg,
    }
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) {
    return {
      category: 'network',
      hint: `无法连接主机${where}：请检查主机地址、IP 或 DNS；内网机器可能需要配置跳板机或连接 VPN。`,
      raw: msg,
    }
  }
  if (/ECONNREFUSED|connection refused/i.test(msg)) {
    return {
      category: 'network',
      hint: `连接被拒绝${where}：请确认端口 ${port || 22} 正确、远程 SSH 服务已启动，并检查防火墙或安全组规则。`,
      raw: msg,
    }
  }
  if (/sftp operation timed out|sftp failed|readdir|writeFile|fastGet|fastPut/i.test(msg)) {
    return {
      category: 'sftp',
      hint: 'SFTP 文件操作失败：可能是远端磁盘或权限不足，或服务器无响应（已触发超时保护），请检查目标路径权限。',
      raw: msg,
    }
  }
  if (/ETIMEDOUT|timed out|timeout/i.test(msg)) {
    return {
      category: 'timeout',
      hint: `连接或操作超时${where}：请检查端口、防火墙与网络连通性后重试。`,
      raw: msg,
    }
  }
  if (/cannot read private key/i.test(msg)) {
    return {
      category: 'credentials',
      hint: '无法读取私钥文件：请检查私钥路径是否存在，以及当前用户是否有读取权限。',
      raw: msg,
    }
  }
  return { category: 'other', hint: msg, raw: msg }
}

/** One-line friendly message: hint (+ raw when it adds information). */
export function friendlyMessage(err, opts = {}) {
  const c = classifyError(err, opts)
  if (c.category === 'other') return c.raw
  if (c.raw && c.raw !== c.hint) return `${c.hint}（原始错误：${c.raw}）`
  return c.hint
}
