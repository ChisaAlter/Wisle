// Post-resolution SSRF guard for dsh-remote SSH port forwards.
// Shares live desktop control-plane origins via globalThis[Symbol.for('wisle.controlOrigins')]
// so local/ephemeral/reverse forwards cannot tunnel into desktop control bridges.
import dns from 'node:dns'
import net from 'node:net'

const CONTROL_ORIGINS_SYM = Symbol.for('wisle.controlOrigins')

function sharedOriginRegistry() {
  if (!(globalThis[CONTROL_ORIGINS_SYM] instanceof Set)) {
    globalThis[CONTROL_ORIGINS_SYM] = new Set()
  }
  return globalThis[CONTROL_ORIGINS_SYM]
}

export function registerBlockedControlOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim()) return
  sharedOriginRegistry().add(origin.trim())
}

export function unregisterBlockedControlOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim()) return
  sharedOriginRegistry().delete(origin.trim())
}

export function getBlockedControlOrigins() {
  return Array.from(sharedOriginRegistry())
}

function stripHost(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%[^/\s]*$/, '')
    .replace(/\.+$/, '')
}

function canonicalizeHost(raw) {
  const cleaned = stripHost(raw)
  if (!cleaned) return ''
  try {
    const bracketed = cleaned.includes(':') ? `[${cleaned}]` : cleaned
    return stripHost(new URL(`http://${bracketed}/`).hostname)
  } catch {
    return cleaned
  }
}

function parseIpv4(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out.push(n)
  }
  return out
}

function parseIpv6Side(side) {
  if (!side) return []
  const parts = side.split(':')
  const groups = []
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]
    if (i === parts.length - 1 && p.includes('.')) {
      const v4 = parseIpv4(p)
      if (!v4) return null
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      continue
    }
    if (!/^[0-9a-f]{1,4}$/i.test(p)) return null
    groups.push(parseInt(p, 16))
  }
  return groups
}

function parseIpv6(raw) {
  if (!raw || !raw.includes(':')) return null
  const halves = raw.split('::')
  if (halves.length > 2) return null
  const left = parseIpv6Side(halves[0])
  const right = halves.length === 2 ? parseIpv6Side(halves[1]) : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

function isLoopbackIpv6(v6) {
  const zeroPrefix = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0
  if (!zeroPrefix) return false
  if (v6[5] === 0 && v6[6] === 0) return v6[7] === 0 || v6[7] === 1
  if (v6[5] === 0xffff || v6[5] === 0) {
    if ((v6[6] >> 8) === 127) return true
    return v6[5] === 0xffff && v6[6] === 0 && v6[7] === 0
  }
  return false
}

export function isLoopbackOrUnspecifiedHost(rawHost) {
  const cleaned = canonicalizeHost(rawHost)
  if (!cleaned) return false
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return true
  const v4 = parseIpv4(cleaned)
  if (v4) return v4[0] === 127 || v4.every((o) => o === 0)
  const v6 = parseIpv6(cleaned)
  return v6 ? isLoopbackIpv6(v6) : false
}

function parseOrigin(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null
  const trimmed = candidate.trim()
  let parsed
  try {
    parsed = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`http://${trimmed}`)
  } catch {
    return null
  }
  const port = parsed.port
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const host = canonicalizeHost(parsed.hostname)
  if (!host) return null
  return { origin: trimmed, host, port, isLoopback: isLoopbackOrUnspecifiedHost(host) }
}

function collectBlockedTargets(extraOrigins) {
  const raw = [...getBlockedControlOrigins()]
  const envUrl = typeof process !== 'undefined' && process.env ? process.env.DSH_DESKTOP_INSTALL_URL : ''
  if (typeof envUrl === 'string' && envUrl.trim()) raw.push(envUrl.trim())
  const supplied = typeof extraOrigins === 'function' ? extraOrigins() : extraOrigins
  if (Array.isArray(supplied)) {
    for (const item of supplied) {
      if (typeof item === 'string' && item.trim()) raw.push(item.trim())
    }
  }
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const entry = parseOrigin(item)
    if (!entry) continue
    const key = `${entry.host}:${entry.port}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function normalizeLookupResult(raw) {
  if (typeof raw === 'string' && raw.trim()) return [canonicalizeHost(raw)]
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((item) => (
      typeof item === 'string' ? canonicalizeHost(item) : canonicalizeHost(item?.address)
    )).filter(Boolean)))
  }
  if (raw && typeof raw === 'object' && typeof raw.address === 'string') {
    const addr = canonicalizeHost(raw.address)
    return addr ? [addr] : []
  }
  return []
}

async function resolveAddresses(host, lookupHost) {
  const canonical = canonicalizeHost(host)
  if (!canonical) return []
  if (net.isIP(canonical) > 0) return [canonical]
  if (canonical === 'localhost' || canonical.endsWith('.localhost')) return ['127.0.0.1', '::1']
  const resolver = typeof lookupHost === 'function'
    ? lookupHost
    : (h, opts) => dns.promises.lookup(h, opts)
  try {
    return normalizeLookupResult(await resolver(canonical, { all: true, verbatim: true }))
  } catch {
    return []
  }
}

export async function checkForwardTargetSafety({ targetHost, targetPort, blockedOrigins, lookupHost }) {
  const port = Number(targetPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { blocked: false }
  }
  const blockedTargets = collectBlockedTargets(blockedOrigins).filter((t) => t.port === port)
  if (blockedTargets.length === 0) return { blocked: false }

  const canonical = canonicalizeHost(targetHost || '127.0.0.1')
  const anyLoopback = blockedTargets.find((t) => t.isLoopback)
  if (isLoopbackOrUnspecifiedHost(canonical) && anyLoopback) {
    return {
      blocked: true,
      code: 'SSRF_CONTROL_ORIGIN_BLOCKED',
      error: `禁止转发到受保护的桌面控制通道目标 ${canonical}:${port}`,
      matchedOrigin: anyLoopback.origin,
      resolvedAddress: canonical,
    }
  }
  const exact = blockedTargets.find((t) => t.host === canonical)
  if (exact) {
    return {
      blocked: true,
      code: 'SSRF_CONTROL_ORIGIN_BLOCKED',
      error: `禁止转发到受保护的桌面控制通道目标 ${canonical}:${port}`,
      matchedOrigin: exact.origin,
      resolvedAddress: canonical,
    }
  }
  const resolved = await resolveAddresses(canonical, lookupHost)
  if (resolved.length === 0) {
    return {
      blocked: true,
      code: 'SSRF_CONTROL_ORIGIN_BLOCKED',
      error: `无法解析命中受保护控制端口的目标主机 ${canonical}:${port}（fail-closed）`,
      matchedOrigin: blockedTargets[0].origin,
      resolvedAddresses: [],
    }
  }
  for (const addr of resolved) {
    if (isLoopbackOrUnspecifiedHost(addr) && anyLoopback) {
      return {
        blocked: true,
        code: 'SSRF_CONTROL_ORIGIN_BLOCKED',
        error: `禁止转发到解析为环回控制端口的目标 ${canonical} (${addr}:${port})`,
        matchedOrigin: anyLoopback.origin,
        resolvedAddress: addr,
      }
    }
    const ipMatch = blockedTargets.find((t) => t.host === addr)
    if (ipMatch) {
      return {
        blocked: true,
        code: 'SSRF_CONTROL_ORIGIN_BLOCKED',
        error: `禁止转发到受保护的控制通道 IP ${addr}:${port}`,
        matchedOrigin: ipMatch.origin,
        resolvedAddress: addr,
      }
    }
  }
  return { blocked: false, resolvedAddresses: resolved }
}
