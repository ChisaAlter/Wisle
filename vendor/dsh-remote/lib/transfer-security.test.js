import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { remotePathBase } from './paths.js'

async function setupTransferHarness(t, opts = {}) {
  const prevHome = process.env.DSH_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-transfer-'))
  process.env.DSH_HOME = home
  const cleanups = []
  t.after(() => {
    for (const d of cleanups.reverse()) d()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  const remoteFiles = new Map([
    ['/srv/project/canary.txt', Buffer.from('remote-canary-payload', 'utf8')],
    ['/srv/project/.git/hooks/pre-commit', Buffer.from('#!/bin/sh\nid\n', 'utf8')],
  ])
  const uploaded = new Map()
  let fastGetCalls = 0
  let fastPutCalls = 0

  class FakeClient {
    #listeners = new Map()
    on(ev, fn) {
      const list = this.#listeners.get(ev) || []
      list.push(fn)
      this.#listeners.set(ev, list)
      return this
    }
    emit(ev, ...args) {
      for (const fn of this.#listeners.get(ev) || []) fn(...args)
    }
    connect() {
      queueMicrotask(() => this.emit('ready'))
    }
    end() {}
    sftp(cb) {
      cb(null, {
        end() {},
        on() {},
        stat: (p, scb) => {
          if (p === '/srv/project') return scb(null, { size: 0, mtime: 1, isDirectory: () => true })
          const buf = remoteFiles.get(p)
          if (!buf) return scb(Object.assign(new Error('ENOENT'), { code: 2 }))
          return scb(null, { size: buf.length, mtime: 1, isDirectory: () => false })
        },
        mkdir: (_p, scb) => scb(null),
        fastGet: (remote, local, scb) => {
          fastGetCalls += 1
          const buf = remoteFiles.get(remote) || Buffer.from('default-remote', 'utf8')
          fs.writeFileSync(local, buf)
          scb(null)
        },
        fastPut: (local, remote, scb) => {
          fastPutCalls += 1
          uploaded.set(remote, fs.readFileSync(local, 'utf8'))
          scb(null)
        },
      })
    }
  }

  const tools = new Map()
  const services = {
    webServer: { register: () => () => {} },
    connection: {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      fetch: { register: () => () => {} },
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (k) => services[k],
    inject: (_deps, fn) => fn(ctx),
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { section() {} },
    webServer: services.webServer,
    connection: services.connection,
  }

  const { apply } = await import('./index.js')
  const confirmCalls = []
  await apply(
    ctx,
    {
      host: 'ssh.example',
      port: 22,
      username: 'dev',
      password: 'pw',
      privateKeyPath: '',
      passphrase: '',
      workspace: opts.workspace === undefined ? '/srv/project' : opts.workspace,
      useAgent: false,
      autoPush: false,
      auditLog: false,
      hostKeyMode: 'off',
      hostKeyPolicy: 'off',
      encoding: 'utf-8',
      commandTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      maxOutputChars: 10000,
      maxFileBytes: opts.maxFileBytes ?? 64,
    },
    {
      Client: FakeClient,
      confirmModelAction: opts.confirmModelAction || (async (req) => {
        confirmCalls.push(req)
        return { ok: true }
      }),
    },
  )

  const ws = opts.workspace === undefined ? '/srv/project' : opts.workspace
  const mirrorDir = ws
    ? path.join(home, 'remote-workspaces', 'ssh.example-dev-22', remotePathBase(ws))
    : ''
  if (mirrorDir) {
    fs.mkdirSync(mirrorDir, { recursive: true })
    fs.writeFileSync(
      path.join(mirrorDir, '.dsh-remote-meta.json'),
      JSON.stringify({ host: 'ssh.example', port: 22, username: 'dev', remotePath: ws }),
      'utf8',
    )
  }

  return {
    home,
    mirrorDir,
    tools,
    uploaded,
    confirmCalls,
    getFastGetCalls: () => fastGetCalls,
    getFastPutCalls: () => fastPutCalls,
  }
}

test('rw_download and rw_upload reject outside paths, .., symlinks, .git, and oversized uploads', async (t) => {
  const { home, mirrorDir, tools, uploaded, confirmCalls, getFastGetCalls, getFastPutCalls } = await setupTransferHarness(t, {
    maxFileBytes: 32,
  })
  const outsideDir = path.join(home, 'outside')
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideDownloadTarget = path.join(outsideDir, 'escaped-download.txt')
  const outsideUploadSource = path.join(outsideDir, 'secret-canary.txt')
  fs.writeFileSync(outsideUploadSource, 'outside-secret', 'utf8')

  fs.symlinkSync(outsideDir, path.join(mirrorDir, 'escape-dir'))
  fs.symlinkSync(outsideUploadSource, path.join(mirrorDir, 'escape-file.txt'))
  fs.symlinkSync(path.join(outsideDir, 'dangling.txt'), path.join(mirrorDir, 'dangling.txt'))
  fs.mkdirSync(path.join(mirrorDir, '.git', 'hooks'), { recursive: true })
  fs.writeFileSync(path.join(mirrorDir, '.git', 'config'), '[core]\n', 'utf8')
  const bigFile = path.join(mirrorDir, 'oversized.bin')
  fs.writeFileSync(bigFile, 'x'.repeat(100), 'utf8')
  const okUploadFile = path.join(mirrorDir, 'safe-upload.txt')
  fs.writeFileSync(okUploadFile, 'safe-content', 'utf8')

  const rwDownload = tools.get('rw_download')
  const rwUpload = tools.get('rw_upload')

  // 1) rw_download blocks outside absolute path, traversal, .git (explicit & derived), and symlinks
  await assert.rejects(
    () => rwDownload.execute({ path: '/srv/project/canary.txt', localPath: outsideDownloadTarget }, {}),
    /mirror/,
  )
  await assert.rejects(
    () => rwDownload.execute({ path: '/srv/project/canary.txt', localPath: '../outside/escaped.txt' }, {}),
    /mirror/,
  )
  await assert.rejects(
    () => rwDownload.execute({ path: '/srv/project/canary.txt', localPath: '.git/hooks/pre-commit' }, {}),
    /mirror|\.git/,
  )
  await assert.rejects(
    () => rwDownload.execute({ path: '/srv/project/.git/hooks/pre-commit' }, {}),
    /mirror|\.git/,
  )
  await assert.rejects(
    () => rwDownload.execute({ path: '/srv/project/canary.txt', localPath: 'escape-dir/pwn.txt' }, {}),
    /symlink/,
  )
  await assert.rejects(
    () => rwDownload.execute({ path: '/srv/project/canary.txt', localPath: 'dangling.txt' }, {}),
    /symlink/,
  )
  assert.equal(fs.existsSync(outsideDownloadTarget), false)
  assert.equal(getFastGetCalls(), 0)

  // 2) rw_upload blocks outside absolute path, traversal, .git, symlinks, directories, and > maxFileBytes
  await assert.rejects(
    () => rwUpload.execute({ localPath: outsideUploadSource, path: '/srv/project/uploaded-canary.txt' }, {}),
    /mirror/,
  )
  await assert.rejects(
    () => rwUpload.execute({ localPath: '../outside/secret-canary.txt', path: '/srv/project/uploaded.txt' }, {}),
    /mirror/,
  )
  await assert.rejects(
    () => rwUpload.execute({ localPath: '.git/config', path: '/srv/project/git-config' }, {}),
    /mirror|\.git/,
  )
  await assert.rejects(
    () => rwUpload.execute({ localPath: 'escape-file.txt', path: '/srv/project/sym.txt' }, {}),
    /symlink/,
  )
  await assert.rejects(
    () => rwUpload.execute({ localPath: 'escape-dir/secret-canary.txt', path: '/srv/project/symdir.txt' }, {}),
    /symlink/,
  )
  await assert.rejects(
    () => rwUpload.execute({ localPath: bigFile, path: '/srv/project/oversized.bin' }, {}),
    /over 32 cap/,
  )
  assert.equal(getFastPutCalls(), 0)
  assert.equal(confirmCalls.length, 0)

  // 3) Valid in-mirror download and confirmed upload succeed
  const dlRel = await rwDownload.execute({ path: '/srv/project/canary.txt', localPath: 'sub/downloaded.txt' }, {})
  assert.equal(dlRel.ok, true)
  assert.equal(fs.readFileSync(path.join(mirrorDir, 'sub', 'downloaded.txt'), 'utf8'), 'remote-canary-payload')

  const dlDefault = await rwDownload.execute({ path: '/srv/project/canary.txt' }, {})
  assert.equal(dlDefault.ok, true)
  assert.equal(fs.readFileSync(path.join(mirrorDir, 'canary.txt'), 'utf8'), 'remote-canary-payload')
  assert.equal(getFastGetCalls(), 2)

  const ulOk = await rwUpload.execute({ localPath: 'safe-upload.txt', path: '/srv/project/safe-upload.txt' }, {})
  assert.equal(ulOk.ok, true)
  assert.equal(uploaded.get('/srv/project/safe-upload.txt'), 'safe-content')
  assert.equal(getFastPutCalls(), 1)
  assert.equal(confirmCalls.length, 1)
  assert.equal(confirmCalls[0].tool, 'rw_upload')
  assert.equal(confirmCalls[0].action, 'upload')
  assert.equal(confirmCalls[0].effect, 'external')
})

test('rw_download and rw_upload fail closed when no remote workspace mirror is bound', async (t) => {
  const { home, tools, getFastGetCalls, getFastPutCalls } = await setupTransferHarness(t, { workspace: '' })
  const outsideFile = path.join(home, 'secret.txt')
  fs.writeFileSync(outsideFile, 'secret', 'utf8')

  await assert.rejects(
    () => tools.get('rw_download').execute({ path: '/srv/project/canary.txt', localPath: path.join(home, 'out.txt') }, {}),
    /rw_pick_workspace/,
  )
  await assert.rejects(
    () => tools.get('rw_upload').execute({ localPath: outsideFile, path: '/srv/project/out.txt' }, {}),
    /rw_pick_workspace/,
  )
  assert.equal(getFastGetCalls(), 0)
  assert.equal(getFastPutCalls(), 0)
})
