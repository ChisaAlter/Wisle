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
      hint: `主机指纹验证失败${where}，可能存在中间人攻击或主机密钥变更。确认安全后，请在远程工作区设置移除旧指纹并重新信任。`,
      raw: msg,
    }
  }
  if (/permission denied|all configured authentication methods failed|authentication failed/i.test(msg)) {
    return {
      category: 'auth',
      hint: `认证失败${where}，请检查账号、密码或私钥；若需动态口令或二次验证，请开启交互式认证。`,
      raw: msg,
    }
  }
  if (/no credentials/i.test(msg)) {
    return {
      category: 'credentials',
      hint: '缺少认证凭据：请填写密码或私钥路径，或为该主机启用 SSH Agent。',
      raw: msg,
    }
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) {
    return {
      category: 'network',
      hint: `无法连接主机${where}，请检查地址或 DNS；内网主机请配跳板机或 VPN。`,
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
      hint: 'SFTP 文件操作失败，请检查远程磁盘空间、路径权限及服务器状态后重试。',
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
  return c.hint
}
