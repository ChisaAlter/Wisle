import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createFsRoutes } from './routes-fs.js'

function makeHarness(overrides = {}) {
  const audits = []
  const sftp = overrides.sftp || {
    async readdir() { return [] },
    async stat() { throw new Error('ENOENT') },
    async readFile() { return Buffer.from('', 'utf8') },
    async writeFile() {},
    async mkdir() {},
    async rename() {},
    async unlink() {},
    async rmdir() {},
    async fastGet(_remote, local) { writeFileSync(local, 'downloaded-bytes', 'utf8') },
  }
  const pool = overrides.pool || {
    platform: 'posix',
    config: { commandTimeoutMs: 5000 },
    async detect() {},
    async sftp() { return sftp },
    async exec() { return { stdout: '' } },
  }
  const binding = overrides.binding || {
    pool,
    ws: '/srv/app',
    host: 'ssh.example',
    username: 'dev',
    port: 22,
    bound: true,
    mirrorDir: overrides.mirrorDir || '',
  }
  const routes = createFsRoutes({
    sendJson(res, status, data) {
      res.status = status
      res.data = data
    },
    async readBody(req) {
      return req.rawBody || ''
    },
    resolveRequestBinding: overrides.resolveRequestBinding || (async () => binding),
    decodeBuf: (buf) => buf.toString('utf8'),
    encodeText: (text) => Buffer.from(String(text), 'utf8'),
    audit: (action, detail, code) => audits.push({ action, detail, code }),
    config: { encoding: 'utf-8', maxFileBytes: 1024, ...(overrides.config || {}) },
    mirrorDirFor: overrides.mirrorDirFor || (() => overrides.mirrorDir || '/tmp/unused-mirror'),
  })

  const byPath = new Map(routes.map((r) => [r.path, r.handler]))
  async function invoke(routePath, { method = 'GET', url = routePath, body } = {}) {
    const req = {
      method,
      url,
      rawBody: body === undefined ? '' : JSON.stringify(body),
    }
    const res = { status: 0, data: null }
    await byPath.get(routePath)(req, res)
    return res
  }

  return { invoke, audits, sftp, pool, binding }
}

test('/dsh-remote/ls lists POSIX dirs, handles Windows root drives, rejects 405, and forwards binding errors', async () => {
  const { invoke } = makeHarness({
    sftp: {
      async readdir(dir) {
        assert.equal(dir, '/srv/app')
        return [
          { filename: 'src', attrs: { isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtime: 10, mode: 0o40755 } },
          { filename: 'a.js', attrs: { isDirectory: () => false, isSymbolicLink: () => false, size: 5, mtime: 20, mode: 0o100644 } },
        ]
      },
    },
  })

  const methodErr = await invoke('/dsh-remote/ls', { method: 'POST' })
  assert.equal(methodErr.status, 405)

  const ok = await invoke('/dsh-remote/ls', { method: 'GET', url: '/dsh-remote/ls?path=%2Fsrv%2Fapp' })
  assert.equal(ok.status, 200)
  assert.equal(ok.data.path, '/srv/app')
  assert.equal(ok.data.platform, 'posix')
  assert.equal(ok.data.bound, true)
  assert.deepEqual(ok.data.items.map((it) => it.path), ['/srv/app/src', '/srv/app/a.js'])

  // Windows root lists drives
  const win = makeHarness({
    pool: {
      platform: 'windows',
      config: { commandTimeoutMs: 5000 },
      async detect() {},
      async exec() { return { stdout: 'C:\\ D:\\\r\n' } },
      async sftp() { throw new Error('sftp should not be called for windows root') },
    },
    binding: null,
  })
  win.binding.pool.platform = 'windows'
  const winDrives = await win.invoke('/dsh-remote/ls', { method: 'GET', url: '/dsh-remote/ls?path=%2F' })
  assert.equal(winDrives.status, 200)
  assert.equal(winDrives.data.platform, 'windows')
  assert.deepEqual(winDrives.data.items.map((d) => d.name), ['C:\\', 'D:\\'])

  // Binding error forwards httpStatus
  const denied = makeHarness({
    async resolveRequestBinding() {
      const err = new Error('session not bound')
      err.httpStatus = 403
      throw err
    },
  })
  const errRes = await denied.invoke('/dsh-remote/ls', { method: 'GET' })
  assert.equal(errRes.status, 403)
  assert.match(errRes.data.error, /session not bound/)
})

test('/dsh-remote/read supports GET and POST, validates path, and rejects 405', async () => {
  const { invoke } = makeHarness({
    sftp: {
      async stat() { return { size: 5, mtime: 99 } },
      async readFile() { return Buffer.from('hello', 'utf8') },
    },
  })

  assert.equal((await invoke('/dsh-remote/read', { method: 'DELETE' })).status, 405)
  assert.equal((await invoke('/dsh-remote/read', { method: 'GET' })).status, 400)

  const getRes = await invoke('/dsh-remote/read', { method: 'GET', url: '/dsh-remote/read?path=%2Fsrv%2Fapp%2Fa.txt' })
  assert.equal(getRes.status, 200)
  assert.equal(getRes.data.content, 'hello')
  assert.equal(getRes.data.mtime, 99)

  const postRes = await invoke('/dsh-remote/read', { method: 'POST', body: { path: '/srv/app/a.txt', maxBytes: 4096 } })
  assert.equal(postRes.status, 200)
  assert.equal(postRes.data.content, 'hello')
})

test('/dsh-remote/write enforces optimistic expectedMtime 409 conflict and writes when mtime matches or file is new', async () => {
  let writeCalls = 0
  let mkdirCalls = []
  let currentMtime = 1000
  let exists = true

  const { invoke, audits } = makeHarness({
    sftp: {
      async stat() {
        if (!exists) throw new Error('ENOENT')
        return { size: 10, mtime: currentMtime }
      },
      async mkdir(d) { mkdirCalls.push(d) },
      async writeFile() {
        writeCalls++
        exists = true
        currentMtime = 1001
      },
    },
  })

  assert.equal((await invoke('/dsh-remote/write', { method: 'GET' })).status, 405)
  assert.equal((await invoke('/dsh-remote/write', { method: 'POST', body: { path: '/' } })).status, 400)

  // Stale expectedMtime → 409 conflict, no write
  const conflict = await invoke('/dsh-remote/write', {
    method: 'POST',
    body: { path: '/srv/app/a.txt', content: 'draft', expectedMtime: 999 },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.data.ok, false)
  assert.equal(conflict.data.code, 'MTIME_CONFLICT')
  assert.match(conflict.data.error, /已被修改/)
  assert.equal(writeCalls, 0, '409 conflict must never overwrite the remote file')

  // Matching expectedMtime → 200 write succeeds
  const ok = await invoke('/dsh-remote/write', {
    method: 'POST',
    body: { path: '/srv/app/a.txt', content: 'updated', expectedMtime: 1000 },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.data.ok, true)
  assert.equal(ok.data.bytes, 7)
  assert.equal(ok.data.mtime, 1001)
  assert.equal(writeCalls, 1)
  assert.equal(audits.at(-1).action, 'write')

  // New file creates parent dirs
  exists = false
  mkdirCalls = []
  const created = await invoke('/dsh-remote/write', {
    method: 'POST',
    body: { path: '/srv/app/new/dir/file.txt', content: 'hi' },
  })
  assert.equal(created.status, 200)
  assert.ok(mkdirCalls.includes('/srv/app/new/dir'))
})

test('/dsh-remote/fs handles mkdir, rename, remove, write, append, unknown op, and 405', async () => {
  const files = new Map([['/srv/app/log.txt', Buffer.from('one\n', 'utf8')]])
  const ops = []

  const { invoke, audits } = makeHarness({
    sftp: {
      async mkdir(d) { ops.push(`mkdir:${d}`) },
      async rename(p, d) { ops.push(`rename:${p}->${d}`) },
      async stat(p) {
        if (p === '/srv/app/dir') return { isDirectory: () => true }
        if (p === '/srv/app/file.txt') return { isDirectory: () => false }
        if (files.has(p)) return { isDirectory: () => false, size: files.get(p).length }
        throw new Error('ENOENT')
      },
      async readdir(dir) {
        return dir === '/srv/app/dir' ? [{ filename: 'child.txt', attrs: { isDirectory: () => false } }] : []
      },
      async unlink(p) { ops.push(`unlink:${p}`) },
      async rmdir(p) { ops.push(`rmdir:${p}`) },
      async readFile(p) {
        if (!files.has(p)) throw new Error('ENOENT')
        return files.get(p)
      },
      async writeFile(p, buf) { files.set(p, buf); ops.push(`write:${p}`) },
    },
  })

  assert.equal((await invoke('/dsh-remote/fs', { method: 'GET' })).status, 405)
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'nope' } })).status, 400)

  // mkdir
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'mkdir', path: '/srv/app/sub' } })).status, 200)
  assert.ok(ops.includes('mkdir:/srv/app/sub'))

  // rename
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'rename', path: '/srv/app/a', dest: '/srv/app/b' } })).status, 200)
  assert.ok(ops.includes('rename:/srv/app/a->/srv/app/b'))

  // remove missing → 404, file → unlink, dir → recursive tree remove
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'remove', path: '/srv/app/missing' } })).status, 404)
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'remove', path: '/srv/app/file.txt' } })).status, 200)
  assert.ok(ops.includes('unlink:/srv/app/file.txt'))
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'remove', path: '/srv/app/dir' } })).status, 200)
  assert.ok(ops.includes('unlink:/srv/app/dir/child.txt'))
  assert.ok(ops.includes('rmdir:/srv/app/dir'))

  // write & append
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'write', path: '/srv/app/new.txt', content: 'hello' } })).status, 200)
  assert.equal(files.get('/srv/app/new.txt').toString('utf8'), 'hello')
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'append', path: '/srv/app/log.txt', content: 'two\n' } })).status, 200)
  assert.equal(files.get('/srv/app/log.txt').toString('utf8'), 'one\ntwo\n')
  assert.ok(audits.some((a) => a.action === 'append'))
})

test('/dsh-remote/fs download enforces maxFileBytes cap, rejects mirror escape, and downloads into mirror', async (t) => {
  const mirrorDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-routes-fs-'))
  t.after(() => rmSync(mirrorDir, { recursive: true, force: true }))

  let statSize = 32
  let fastGetCalled = 0
  const { invoke } = makeHarness({
    mirrorDir,
    config: { maxFileBytes: 100 },
    sftp: {
      async stat(p) {
        if (p === '/srv/app/missing.txt') throw new Error('ENOENT')
        return { size: statSize }
      },
      async fastGet(_remote, local) {
        fastGetCalled++
        writeFileSync(local, 'remote-payload', 'utf8')
      },
    },
  })

  // Missing file → 404
  assert.equal((await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'download', path: '/srv/app/missing.txt' } })).status, 404)

  // Over maxFileBytes cap → 400
  statSize = 500
  const tooBig = await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'download', path: '/srv/app/big.bin' } })
  assert.equal(tooBig.status, 400)
  assert.match(tooBig.data.error, /over 100 cap/)
  assert.equal(fastGetCalled, 0)

  // Path equal to workspace root (empty relative path under mirror) → 400 invalid download target path
  statSize = 32
  const rootEscape = await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'download', path: '/srv/app' } })
  assert.equal(rootEscape.status, 400)
  assert.match(rootEscape.data.error, /invalid download target path/)
  assert.equal(fastGetCalled, 0)

  // Valid file inside workspace downloads into mirrorDir
  const ok = await invoke('/dsh-remote/fs', { method: 'POST', body: { op: 'download', path: '/srv/app/sub/ok.txt' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.data.ok, true)
  assert.equal(ok.data.bytes, 32)
  assert.equal(ok.data.local, path.join(mirrorDir, 'sub', 'ok.txt'))
  assert.equal(readFileSync(ok.data.local, 'utf8'), 'remote-payload')
  assert.equal(fastGetCalled, 1)
})
