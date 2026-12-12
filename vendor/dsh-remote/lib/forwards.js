// dsh-remote — SSH port forwarding manager (local & reverse tunnels).
//
// Local forward: listen on 127.0.0.1:<listenPort> → every connection is
// piped through the SSH channel to <targetHost>:<targetPort> on the remote.
// Reverse forward: ask the remote to listen on 127.0.0.1:<listenPort> and pipe
// incoming connections back to <targetHost>:<targetPort> on the LOCAL side
// (ssh2 `forwardIn` + the client `tcp connection` event; requires AllowTcpForwarding on
// the remote sshd).
//
// Definitions persist in forwards.json; forwards become active only while the
// SSH connection is up (auto-restart on connect when `autoStart: true`), and
// every tunnel is torn down when the pool disconnects — reverse tunnels are
// never auto-restarted (they would re-expose a local port without asking).
import net from 'node:net'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { checkForwardTargetSafety } from './control-guard.js'

export class ForwardManager {
  /** @param {object} pool SshPool (needs .connect() returning the ssh2 client). */
  constructor(pool, { file, blockedControlOrigins, lookupHost } = {}) {
    this.pool = pool
    this.file = file || null
    this.blockedControlOrigins = blockedControlOrigins || null
    this.lookupHost = typeof lookupHost === 'function' ? lookupHost : null
    this.defs = this._load()
    this.servers = new Map() // id → { server | remoteListen, sockets:Set, client }
    this.ephemerals = new Map() // id → { id, sessionId, targetHost, targetPort, listenPort, localHost, leaseTtlMs, leaseExpiresAtMs, leaseTimer, onLeaseExpired }
    this.client = null
    this.onTcpip = null
    this.onClose = null
    this.attach = this.attach.bind(this)
  }

  _load() {
    if (!this.file) return []
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8'))
      if (Array.isArray(j.defs)) return j.defs
    } catch (error) { if (error?.code !== 'ENOENT') throw new Error('无法读取端口转发配置；请检查文件权限与 JSON 格式后重试。', { cause: error }); }
    return []
  }

  _save() {
    if (!this.file) return
    try {
      mkdirSync(path.dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify({ defs: this.defs }, null, 2))
    } catch (error) { throw new Error('无法保存端口转发配置；请检查应用数据目录的写入权限后重试。', { cause: error }); }
  }

  /** Called by the pool after a successful connect: restore autoStart tunnels. */
  attach(client, machineId = null) {
    if (this.client === client) return
    this.client = client
    this.machineId = machineId || null
    this.onTcpip = (info, accept, reject) => this._handleTcpip(info, accept, reject)
    client.on('tcp connection', this.onTcpip)
    this.onClose = () => this.stopAll()
    client.on('close', this.onClose)
    for (const d of this.defs) {
      if (d.autoStart && d.direction === 'local' && !this.servers.has(d.id)
        && (!d.machineId || (Boolean(this.machineId) && d.machineId === this.machineId))) {
        this.start(d).catch((error) => { console.warn('[vendor/dsh-remote/lib/forwards.js] background operation failed', error); })
      }
    }
  }

  detach() {
    this.stopAll()
    if (this.client) {
      if (this.onTcpip) this.client.removeListener('tcp connection', this.onTcpip)
      if (this.onClose) this.client.removeListener('close', this.onClose)
    }
    this.client = null
    this.onTcpip = null
    this.onClose = null
  }

  list() {
    return this.defs.map((d) => ({
      id: d.id,
      direction: d.direction,
      listenPort: d.listenPort,
      targetHost: d.targetHost,
      targetPort: d.targetPort,
      machineId: d.machineId || null,
      autoStart: !!d.autoStart,
      active: this.servers.has(d.id),
    }))
  }

  _defId() {
    return 'fwd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  }

  /** Create a forward definition (persisted). Does NOT start it. */
  define({ direction = 'local', listenPort, targetHost, targetPort, autoStart = false, machineId } = {}) {
    const d = {
      id: this._defId(),
      direction: direction === 'reverse' ? 'reverse' : 'local',
      listenPort: Number(listenPort),
      targetHost: String(targetHost || '127.0.0.1'),
      targetPort: Number(targetPort),
      autoStart: !!autoStart,
      machineId: machineId || null,
    }
    this.defs.push(d)
    try { this._save() } catch (error) { this.defs.pop(); throw error }
    return d
  }

  remove(id) {
    this.stop(id)
    const i = this.defs.findIndex((d) => d.id === id)
    if (i >= 0) { const [removed] = this.defs.splice(i, 1); try { this._save() } catch (error) { this.defs.splice(i, 0, removed); throw error } return true }
    return false
  }

  async _checkTargetSafety(targetHost, targetPort) {
    return await checkForwardTargetSafety({
      targetHost,
      targetPort,
      blockedOrigins: this.blockedControlOrigins,
      lookupHost: this.lookupHost,
    })
  }

  _clearEphemeralLeaseTimer(eph) {
    if (!eph || !eph.leaseTimer) return
    clearTimeout(eph.leaseTimer)
    eph.leaseTimer = null
  }

  _armEphemeralLease(eph, ttlMs, onLeaseExpired) {
    this._clearEphemeralLeaseTimer(eph)
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      eph.leaseTtlMs = null
      eph.leaseExpiresAtMs = null
      return
    }
    const cleanTtl = Math.max(10, Math.trunc(ttlMs))
    eph.leaseTtlMs = cleanTtl
    eph.leaseExpiresAtMs = Date.now() + cleanTtl
    if (typeof onLeaseExpired === 'function') eph.onLeaseExpired = onLeaseExpired
    eph.leaseTimer = setTimeout(() => {
      eph.leaseTimer = null
      if (!this.servers.has(eph.id) && !this.ephemerals.has(eph.id)) return
      const cb = eph.onLeaseExpired
      this.stop(eph.id)
      if (typeof cb === 'function') {
        try {
          cb({
            id: eph.id,
            sessionId: eph.sessionId,
            targetHost: eph.targetHost,
            targetPort: eph.targetPort,
            reason: 'lease_expired',
          })
        } catch { /* ignore lease callback errors */ }
      }
    }, cleanTtl)
    if (typeof eph.leaseTimer.unref === 'function') eph.leaseTimer.unref()
  }

  _publicEphemeralRecord(eph) {
    return {
      id: eph.id,
      sessionId: eph.sessionId,
      targetHost: eph.targetHost,
      targetPort: eph.targetPort,
      listenPort: eph.listenPort,
      localHost: eph.localHost,
      ...(eph.leaseExpiresAtMs ? { leaseExpiresAtMs: eph.leaseExpiresAtMs } : {}),
    }
  }

  async start(def) {
    const d = this.defs.find((x) => x.id === def.id) || def
    if (this.servers.has(d.id)) return { ok: true, active: true }
    const safety = await this._checkTargetSafety(d.targetHost, d.targetPort)
    if (safety.blocked) {
      return { ok: false, code: safety.code, error: safety.error }
    }
    let client = await this.pool.connect()
    if (!this.client) this.attach(client)
    if (this.client !== client) {
      // The pool reconnected while we were connecting — retry on the live client.
      client = this.client
    }
    try {
      if (d.direction === 'reverse') {
        await this._startReverse(d, client)
      } else {
        await this._startLocal(d, client)
      }
      return { ok: true, active: true }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  }

  _ephemeralId() {
    return 'eph-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  }

  _findActiveEphemeral(sid, host, port) {
    for (const eph of this.ephemerals.values()) {
      if (eph.sessionId === sid && eph.targetHost === host && eph.targetPort === port && this.servers.has(eph.id)) {
        return eph
      }
    }
    return null
  }

  _maybeApplyLease(record, leaseTtlMs, onLeaseExpired) {
    const ttl = leaseTtlMs != null ? Number(leaseTtlMs) : NaN
    if (Number.isFinite(ttl) && ttl > 0) {
      this._armEphemeralLease(record, ttl, onLeaseExpired)
    }
  }

  _normalizeEphemeralTarget(targetHost, targetPort, sessionId) {
    const host = String(targetHost || '127.0.0.1').trim() || '127.0.0.1'
    const port = Number(targetPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: `无效的目标端口: ${targetPort}` }
    }
    const sid = sessionId != null && String(sessionId).trim() ? String(sessionId).trim() : null
    return { ok: true, host, port, sid }
  }

  /**
   * Create or reuse an ephemeral session-scoped local SSH tunnel bound to an
   * OS-assigned loopback port (`127.0.0.1:0`). Never persisted to `forwards.json`.
   * Automatically torn down when the session closes, the lease expires, or the SSH pool disconnects.
   */
  async startEphemeral({ targetHost = '127.0.0.1', targetPort, sessionId = null, leaseTtlMs = null, onLeaseExpired = null } = {}) {
    const parsed = this._normalizeEphemeralTarget(targetHost, targetPort, sessionId)
    if (!parsed.ok) return parsed
    const { host, port, sid } = parsed
    const safety = await this._checkTargetSafety(host, port)
    if (safety.blocked) return { ok: false, code: safety.code, error: safety.error }
    const existing = this._findActiveEphemeral(sid, host, port)
    if (existing) {
      this._maybeApplyLease(existing, leaseTtlMs, onLeaseExpired)
      return { ok: true, reused: true, ...this._publicEphemeralRecord(existing) }
    }
    let client = await this.pool.connect()
    if (!this.client) this.attach(client)
    if (this.client) client = this.client
    const def = { id: this._ephemeralId(), direction: 'local', listenPort: 0, targetHost: host, targetPort: port }
    try {
      const listenPort = await this._startLocal(def, client)
      const record = {
        id: def.id, sessionId: sid, targetHost: host, targetPort: port, listenPort, localHost: '127.0.0.1',
        leaseTtlMs: null, leaseExpiresAtMs: null, leaseTimer: null,
        onLeaseExpired: typeof onLeaseExpired === 'function' ? onLeaseExpired : null,
      }
      this.ephemerals.set(def.id, record)
      this._maybeApplyLease(record, leaseTtlMs, onLeaseExpired)
      return { ok: true, reused: false, ...this._publicEphemeralRecord(record) }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  }

  /** Heartbeat/renew an active ephemeral forward's local lease timer. */
  renewEphemeralLease(id, ttlMs = undefined) {
    const eph = this.ephemerals.get(id)
    if (!eph || !this.servers.has(id)) {
      return { ok: false, code: 'LEASE_NOT_FOUND', error: `临时转发不存在或已过期: ${id}` }
    }
    const nextTtl = ttlMs !== undefined ? Number(ttlMs) : eph.leaseTtlMs
    if (!Number.isFinite(nextTtl) || nextTtl <= 0) {
      return { ok: false, code: 'VALIDATION_ERROR', error: '续租需要正整数 ttlMs' }
    }
    this._armEphemeralLease(eph, nextTtl, eph.onLeaseExpired)
    return { ok: true, id, leaseExpiresAtMs: eph.leaseExpiresAtMs }
  }

  /** List active ephemeral tunnels, optionally filtered by sessionId. */
  listEphemeral(sessionId = undefined) {
    const out = []
    for (const eph of this.ephemerals.values()) {
      if (!this.servers.has(eph.id)) continue
      if (sessionId !== undefined && eph.sessionId !== sessionId) continue
      out.push({ ...this._publicEphemeralRecord(eph), active: true })
    }
    return out
  }

  /** Stop a single ephemeral tunnel by id. */
  stopEphemeral(id) {
    if (!this.ephemerals.has(id)) return false
    this.stop(id)
    return true
  }

  /** Stop all ephemeral tunnels owned by a given workspace session. */
  stopEphemeralsForSession(sessionId) {
    let stopped = 0
    for (const [id, eph] of [...this.ephemerals.entries()]) {
      if (eph.sessionId === sessionId) {
        this.stop(id)
        stopped++
      }
    }
    return stopped
  }

  _startLocal(d, client) {
    return new Promise((resolve, reject) => {
      const sockets = new Set()
      const server = net.createServer((socket) => {
        sockets.add(socket)
        void this._checkTargetSafety(d.targetHost, d.targetPort).then((safety) => {
          if (safety.blocked || socket.destroyed) {
            sockets.delete(socket)
            try { socket.destroy() } catch { /* ignore */ }
            return
          }
          const connectHost = (safety.resolvedAddresses && safety.resolvedAddresses[0]) || d.targetHost
          client.forwardOut('127.0.0.1', 0, connectHost, d.targetPort, (err, channel) => {
            if (err) { sockets.delete(socket); socket.destroy(); return }
            socket.pipe(channel)
            channel.pipe(socket)
            const kill = () => {
              sockets.delete(socket)
              try { socket.destroy() } catch { /* The peer may have closed first; still release the other half of the tunnel. */ }
              try { channel.close() } catch { /* The peer may have closed first; still release the other half of the tunnel. */ }
            }
            socket.on('error', kill)
            channel.on('error', kill)
            socket.on('close', kill)
            channel.on('close', kill)
          })
        }, () => {
          sockets.delete(socket)
          try { socket.destroy() } catch { /* ignore */ }
        })
      })
      server.on('error', (e) => reject(new Error(`本地转发 ${d.listenPort} 启动失败: ${e.message}`)))
      server.listen(d.listenPort, '127.0.0.1', () => {
        const addr = server.address()
        const boundPort = addr && typeof addr === 'object' ? addr.port : d.listenPort
        this.servers.set(d.id, { kind: 'local', server, sockets, client })
        resolve(boundPort)
      })
    })
  }

  _startReverse(d, client) {
    return new Promise((resolve, reject) => {
      // ssh2 calls the remote TCP listen API `forwardIn` (NOT openssh_forwardIn,
      // which in ssh2 >= 1.16 is stream-local only).
      if (typeof client.forwardIn !== 'function') {
        return reject(new Error('此 ssh2 版本不支持反向转发 (forwardIn)'))
      }
      client.forwardIn('127.0.0.1', d.listenPort, (err) => {
        if (err) return reject(new Error(`远端监听 ${d.listenPort} 失败: ${(err && err.message) || err}`))
        this.servers.set(d.id, { kind: 'reverse', sockets: new Set(), client })
        resolve()
      })
    })
  }

  _handleTcpip(info, accept, reject) {
    let matchedEntry = null
    let matchedDef = null
    for (const entry of this.servers.values()) {
      if (entry.kind === 'reverse' && Number(info.destPort) === Number(this._defFor(entry).listenPort)) {
        matchedEntry = entry
        matchedDef = this._defFor(entry)
        break
      }
    }
    if (!matchedEntry || !matchedDef) {
      reject()
      return
    }
    void this._checkTargetSafety(matchedDef.targetHost, matchedDef.targetPort).then((safety) => {
      if (safety.blocked || !this.servers.has(matchedDef.id)) {
        reject()
        return
      }
      const connectHost = (safety.resolvedAddresses && safety.resolvedAddresses[0]) || matchedDef.targetHost
      const channel = accept()
      const socket = net.connect({ host: connectHost, port: matchedDef.targetPort })
      socket.pipe(channel)
      channel.pipe(socket)
      matchedEntry.sockets.add(socket)
      const kill = () => {
        try { socket.destroy() } catch { /* The peer may have already destroyed its socket. */ }
        try { channel.close() } catch { /* The SSH channel may have already closed. */ }
        matchedEntry.sockets.delete(socket)
      }
      socket.on('error', kill)
      channel.on('error', kill)
      socket.on('close', kill)
    }, () => {
      reject()
    })
  }

  _defFor(entry) {
    for (const d of this.defs) {
      if (this.servers.has(d.id) && this.servers.get(d.id) === entry) return d
    }
    return { listenPort: 0, targetHost: '127.0.0.1', targetPort: 0 }
  }

  stop(id) {
    const eph = this.ephemerals.get(id)
    if (eph) this._clearEphemeralLeaseTimer(eph)
    const entry = this.servers.get(id)
    if (!entry) {
      this.ephemerals.delete(id)
      return
    }
    try {
      if (entry.kind === 'local') {
        entry.server.close()
      } else if (entry.client && typeof entry.client.unforwardIn === 'function') {
        const d = this._defFor(entry)
        entry.client.unforwardIn('127.0.0.1', d.listenPort, () => {})
      }
    } catch { /* Even if unforwarding fails, revoke accepted sockets below. */ }
    // unforwardIn cancels new connections only; revoke accepted channels too.
    // Each target socket's close handler also closes its SSH channel.
    for (const socket of entry.sockets) { try { socket.destroy() } catch { /* A previously closed socket needs no further teardown. */ } }
    entry.sockets.clear()
    this.servers.delete(id)
    this.ephemerals.delete(id)
  }

  stopAll() {
    for (const id of [...this.servers.keys()]) this.stop(id)
  }
}
