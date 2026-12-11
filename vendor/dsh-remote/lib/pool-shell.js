// Interactive PTY shell and partial SFTP helpers for SshPool.
import { shq, toSftpPath } from './paths.js'

const RETRYABLE_SHELL_ERR = /channel open failure|open failed|unexpected .* session termination|session termination|disconnect/i

function openRawShell(client, windowOpts, shellOpts) {
  return new Promise((resolve, reject) => {
    const cb = (err, stream) => (err ? reject(err) : resolve(stream))
    try {
      if (shellOpts) client.shell(windowOpts, shellOpts, cb)
      else client.shell(windowOpts, cb)
    } catch (err) {
      reject(err)
    }
  })
}

async function openShellWithRetry(pool, initialClient, windowOpts, shellOpts, expectedTargetEpoch) {
  if (pool.targetEpoch !== expectedTargetEpoch) {
    throw new Error('ssh target changed during shell open')
  }
  let retried = false
  let c = initialClient
  while (true) {
    try {
      return await openRawShell(c, windowOpts, shellOpts)
    } catch (err) {
      const msg = String((err && err.message) || err)
      if (!retried && RETRYABLE_SHELL_ERR.test(msg)) {
        if (pool.targetEpoch !== expectedTargetEpoch) {
          throw new Error('ssh target changed during shell open', { cause: err })
        }
        retried = true
        if (pool.client === c) pool.invalidate()
        try {
          c = await pool.connect()
        } catch (e2) {
          throw new Error('ssh shell failed (reconnect): ' + ((e2 && e2.message) || e2), { cause: e2 })
        }
        if (pool.targetEpoch !== expectedTargetEpoch) {
          throw new Error('ssh target changed during shell open', { cause: err })
        }
        continue
      }
      throw new Error('ssh shell failed: ' + msg, { cause: err })
    }
  }
}

function wrapShellStream(pool, stream, cwd) {
  pool._shells.add(stream)
  const dataListeners = new Set()
  const exitListeners = new Set()
  let closed = false
  let exitCode = 0
  let resolveClosed
  const closedPromise = new Promise((resolve) => { resolveClosed = resolve })

  const emitExit = (code) => {
    if (closed) return
    closed = true
    pool._shells.delete(stream)
    const finalCode = Number.isFinite(Number(code)) ? Number(code) : exitCode
    for (const fn of exitListeners) {
      try { fn(finalCode) } catch { /* listener errors must not break teardown */ }
    }
    resolveClosed()
  }

  const emitData = (chunk) => {
    if (closed) return
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    for (const fn of dataListeners) {
      try { fn(text) } catch { /* listener errors must not break stream delivery */ }
    }
  }

  stream.on('data', emitData)
  if (stream.stderr && typeof stream.stderr.on === 'function') {
    stream.stderr.on('data', emitData)
  }
  stream.on('exit', (code) => {
    if (Number.isFinite(Number(code))) exitCode = Number(code)
  })
  stream.on('close', (code) => {
    emitExit(code !== undefined && code !== null ? code : exitCode)
  })
  stream.on('error', () => {
    emitExit(exitCode || 1)
  })

  if (cwd) {
    try {
      stream.write(`cd ${shq(cwd)}\n`)
    } catch { /* ignore initial cd write error if channel closed immediately */ }
  }

  return {
    stream,
    write(data) {
      if (closed) return
      stream.write(String(data ?? ''))
    },
    resize(nextCols, nextRows) {
      if (closed) return
      if (typeof stream.setWindow === 'function') {
        stream.setWindow(nextRows, nextCols, 0, 0)
      }
    },
    pause() {
      if (closed) return
      if (typeof stream.pause === 'function') stream.pause()
    },
    resume() {
      if (closed) return
      if (typeof stream.resume === 'function') stream.resume()
    },
    onData(fn) {
      if (typeof fn === 'function') dataListeners.add(fn)
      return () => dataListeners.delete(fn)
    },
    onExit(fn) {
      if (typeof fn === 'function') {
        if (closed) fn(exitCode)
        else exitListeners.add(fn)
      }
      return () => exitListeners.delete(fn)
    },
    kill() {
      if (closed) return Promise.resolve()
      try { if (typeof stream.signal === 'function') stream.signal('SIGHUP') } catch { /* ignore */ }
      try { if (typeof stream.end === 'function') stream.end() } catch { /* ignore */ }
      try { if (typeof stream.close === 'function') stream.close() } catch { /* ignore */ }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          emitExit(exitCode)
          resolve()
        }, 2000)
        if (typeof timer.unref === 'function') timer.unref()
        closedPromise.then(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

export function openPoolShell(pool, opts = {}) {
  const expectedTargetEpoch = opts.expectedTargetEpoch !== undefined ? opts.expectedTargetEpoch : pool.targetEpoch
  if (pool.targetEpoch !== expectedTargetEpoch) {
    return Promise.reject(new Error('ssh target changed during shell open'))
  }
  const cols = Number.isFinite(Number(opts.cols)) && Number(opts.cols) > 0 ? Math.trunc(Number(opts.cols)) : 120
  const rows = Number.isFinite(Number(opts.rows)) && Number(opts.rows) > 0 ? Math.trunc(Number(opts.rows)) : 30
  const term = typeof opts.term === 'string' && opts.term.trim() ? opts.term.trim() : 'xterm-256color'
  const cwd = typeof opts.cwd === 'string' ? opts.cwd.trim() : ''
  const windowOpts = { cols, rows, term }
  const shellOpts = opts.env && typeof opts.env === 'object' ? { env: opts.env } : null

  return pool.connect().then(async (initialClient) => {
    const stream = await openShellWithRetry(pool, initialClient, windowOpts, shellOpts, expectedTargetEpoch)
    if (pool.targetEpoch !== expectedTargetEpoch) {
      try { stream.close() } catch { /* ignore */ }
      throw new Error('ssh target changed during shell open')
    }
    return wrapShellStream(pool, stream, cwd)
  })
}

export function closePoolShells(shells) {
  for (const stream of [...shells]) {
    shells.delete(stream)
    try { if (typeof stream.end === 'function') stream.end() } catch { /* ignore */ }
    try { if (typeof stream.close === 'function') stream.close() } catch { /* ignore */ }
  }
}

const RETRYABLE_SFTP_READ_ERR = /channel open failure|open failed|unexpected sftp session termination|session termination|no response from server|not connected|stream closed|disconnect/i

export function readPartialSftp(sftp, clearThis, p, offset, length, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = toSftpPath(p)
    const want = Math.max(0, Number(length) || 0)
    let settled = false
    let openHandle = null
    const closeHandle = () => {
      const h = openHandle
      openHandle = null
      if (h) {
        try { sftp.close(h, () => {}) } catch { /* ignore */ }
      }
    }
    const finish = (e, v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      closeHandle()
      if (e) {
        if (RETRYABLE_SFTP_READ_ERR.test(String((e && e.message) || e))) clearThis()
        reject(e)
      } else {
        resolve(v)
      }
    }
    const timer = setTimeout(() => finish(new Error('sftp operation timed out')), timeoutMs)
    if (want === 0) { finish(null, Buffer.alloc(0)); return }
    try {
      sftp.open(target, 'r', (e, handle) => {
        if (e) return finish(e)
        if (settled) { try { sftp.close(handle, () => {}) } catch { /* ignore */ } return }
        openHandle = handle
        const buf = Buffer.alloc(want)
        let totalRead = 0
        const readNext = () => {
          if (settled) return
          const remaining = want - totalRead
          if (remaining <= 0) return finish(null, buf.subarray(0, totalRead))
          sftp.read(handle, buf, totalRead, remaining, offset + totalRead, (e2, bytesRead, data) => {
            if (settled) return
            if (e2) return finish(e2)
            if (!bytesRead || bytesRead <= 0) return finish(null, buf.subarray(0, totalRead))
            if (Buffer.isBuffer(data) && data !== buf) {
              data.copy(buf, totalRead, 0, Math.min(bytesRead, remaining))
            }
            totalRead += Math.min(bytesRead, remaining)
            if (totalRead >= want) return finish(null, buf.subarray(0, totalRead))
            readNext()
          })
        }
        readNext()
      })
    } catch (e) {
      finish(e)
    }
  })
}
