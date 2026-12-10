import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('dsh-remote apply skips eager loading of iconv-lite, ssh2, sync, search, and sshconfig when idle', async (t) => {
  const prevHome = process.env.DSH_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-lazy-'))
  process.env.DSH_HOME = home

  const loadedUrls = []
  const hook = registerHooks({
    load(url, context, nextLoad) {
      loadedUrls.push(url)
      return nextLoad(url, context)
    },
  })

  const cleanups = []
  t.after(() => {
    hook.deregister()
    for (const d of cleanups.reverse()) d()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  const tools = new Map()
  const routes = []
  const services = {
    webServer: { register: (r) => { routes.push(r); return () => {} } },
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
  }

  const stored = new Map()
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
    exec(cmd, opts, cb) {
      const done = typeof opts === 'function' ? opts : cb
      const outListeners = []
      const closeListeners = []
      const stream = {
        on: (ev, fn) => {
          if (ev === 'data') outListeners.push(fn)
          if (ev === 'close') closeListeners.push(fn)
          return stream
        },
        stderr: { on: () => {} },
      }
      done(null, stream)
      queueMicrotask(() => {
        const reply = String(cmd).includes('pwd') ? '/work\n' : 'ok\n'
        for (const fn of outListeners) fn(Buffer.from(reply))
        for (const fn of closeListeners) fn(0)
      })
    }
    sftp(cb) {
      cb(null, {
        end() {},
        on() {},
        stat: (p, scb) => {
          if (p === '/work') return scb(null, { size: 0, mtime: 1, isDirectory: () => true })
          const buf = stored.get(p)
          if (!buf) return scb(Object.assign(new Error('No such file'), { code: 2 }))
          return scb(null, { size: buf.length, mtime: 1, isDirectory: () => false })
        },
        mkdir: (_p, scb) => scb(null),
        writeFile: (p, data, scb) => { stored.set(p, Buffer.from(data)); scb(null) },
        readFile: (p, scb) => scb(null, stored.get(p) || Buffer.alloc(0)),
      })
    }
  }

  const mod = await import(`./index.js?lazy=${Date.now()}`)
  await mod.apply(
    ctx,
    {
      host: '',
      port: 22,
      username: '',
      password: '',
      privateKeyPath: '',
      passphrase: '',
      useAgent: false,
      autoPush: false,
      auditLog: false,
      hostKeyMode: 'off',
      hostKeyPolicy: 'off',
      encoding: 'utf-8',
      commandTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      maxFileBytes: 1024 * 1024,
    },
    { Client: FakeClient },
  )

  for (const heavy of ['iconv-lite', '/ssh2/', '/lib/sync.js', '/lib/search.js', '/lib/sshconfig.js']) {
    assert.equal(
      loadedUrls.some((u) => u.includes(heavy)),
      false,
      `expected ${heavy} not to be loaded on idle startup`,
    )
  }

  // Triggering `/dsh-remote/ssh-config` loads `./sshconfig.js` lazily on demand.
  const sshConfigRoute = routes.find((r) => r.path === '/dsh-remote/ssh-config')
  assert.ok(sshConfigRoute)
  let body = ''
  const res = {
    statusCode: 0,
    headersSent: false,
    setHeader() {},
    writeHead(code) { this.statusCode = code },
    end(chunk) { body = String(chunk ?? '') },
  }
  await sshConfigRoute.handler(
    { method: 'GET', url: '/dsh-remote/ssh-config', headers: {} },
    res,
  )
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(body).ok, true)
  assert.equal(loadedUrls.some((u) => u.includes('/lib/sshconfig.js')), true)

  // Connect fake session and verify UTF-8 never loads iconv-lite, while GBK loads it lazily.
  const connectTool = tools.get('rw_connect')
  const writeTool = tools.get('rw_write_file')
  const readTool = tools.get('rw_read_file')
  assert.ok(connectTool && writeTool && readTool)

  const exec = { agent: { id: 'sess-lazy-1', session: { id: 'sess-lazy-1', header: {} } } }
  const connRes = await connectTool.execute({ host: '127.0.0.1', username: 'alice', password: 'test-pw', workspace: '/work', save: false }, exec)
  assert.ok(connRes?.text)

  await writeTool.execute({ path: '/work/utf8.txt', content: '你好UTF8', mkdir: false }, exec)
  const utf8Read = await readTool.execute({ path: '/work/utf8.txt' }, exec)
  assert.match(utf8Read.text, /你好UTF8/)
  assert.equal(loadedUrls.some((u) => u.includes('iconv-lite')), false, 'UTF-8 read/write must not load iconv-lite')

  await writeTool.execute({ path: '/work/gbk.txt', content: '中文GBK', encoding: 'gbk', mkdir: false }, exec)
  assert.equal(loadedUrls.some((u) => u.includes('iconv-lite')), true, 'GBK write must load iconv-lite on demand')
  // Confirm stored bytes are actually GBK (not UTF-8).
  assert.deepEqual(stored.get('/work/gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x47, 0x42, 0x4b]))
  const gbkRead = await readTool.execute({ path: '/work/gbk.txt', encoding: 'gbk' }, exec)
  assert.match(gbkRead.text, /中文GBK/)
})
