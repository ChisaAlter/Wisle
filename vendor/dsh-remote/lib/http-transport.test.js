import assert from 'node:assert/strict'
import test from 'node:test'
import { connectionRoute, registerHttpTransports } from './http-transport.js'

async function readAllStream(req) {
  const chunks = []
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c)
  return Buffer.concat(chunks).toString('utf8')
}

test('connectionRoute validates /dsh-remote/ prefix and maps route metadata', () => {
  assert.throws(
    () => connectionRoute({ path: '/other/route', handler: async () => {} }),
    /expected a plugin route under \/dsh-remote\//,
  )
  const mapped = connectionRoute({ path: '/dsh-remote/status', handler: async () => {} })
  assert.equal(mapped.path, '/api/dsh-remote/status')
  assert.deepEqual(mapped.methods, ['GET', 'POST'])
  assert.equal(mapped.requestBody, 'buffered')
})

test('connectionRoute forwards query string, headers, and status from legacy handler', async () => {
  let seen = null
  const mapped = connectionRoute({
    path: '/dsh-remote/ls',
    async handler(req, res) {
      seen = { method: req.method, url: req.url }
      res.writeHead(201, { 'Content-Type': 'application/json', 'X-Custom': 'yes' })
      res.end(JSON.stringify({ ok: true }))
    },
  })

  const response = await mapped.fetch(new Request('http://localhost/api/dsh-remote/ls?path=%2Fsrv', { method: 'GET' }))
  assert.deepEqual(seen, { method: 'GET', url: '/dsh-remote/ls?path=%2Fsrv' })
  assert.equal(response.status, 201)
  assert.equal(response.headers.get('x-custom'), 'yes')
  assert.deepEqual(await response.json(), { ok: true })
})

test('connectionRoute enforces 1 MiB MAX_BODY_BYTES cap with 413 and allows exact 1 MiB', async () => {
  let handlerCalls = 0
  const mapped = connectionRoute({
    path: '/dsh-remote/write',
    async handler(req, res) {
      handlerCalls++
      const text = await readAllStream(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ len: Buffer.byteLength(text, 'utf8') }))
    },
  })

  const exactBuf = Buffer.alloc(1024 * 1024, 0x61)
  const okRes = await mapped.fetch(new Request('http://localhost/api/dsh-remote/write', {
    method: 'POST',
    body: exactBuf,
  }))
  assert.equal(okRes.status, 200)
  assert.deepEqual(await okRes.json(), { len: 1024 * 1024 })
  assert.equal(handlerCalls, 1)

  const overBuf = Buffer.alloc(1024 * 1024 + 1, 0x61)
  const rejected = await mapped.fetch(new Request('http://localhost/api/dsh-remote/write', {
    method: 'POST',
    body: overBuf,
  }))
  assert.equal(rejected.status, 413)
  assert.deepEqual(await rejected.json(), { ok: false, error: 'request body too large' })
  assert.equal(handlerCalls, 1, 'oversized request must not reach handler')
})

test('connectionRoute reassembles multi-byte UTF-8 split across stream chunks', async () => {
  const payload = JSON.stringify({ text: '你好世界🚀远程工作区' })
  const raw = Buffer.from(payload, 'utf8')
  // Split right in the middle of a multi-byte UTF-8 character
  const splitAt = raw.indexOf(Buffer.from('你', 'utf8')) + 1
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(raw.subarray(0, splitAt))
      controller.enqueue(raw.subarray(splitAt))
      controller.close()
    },
  })

  const mapped = connectionRoute({
    path: '/dsh-remote/write',
    async handler(req, res) {
      // Simulate a legacy string-concat body reader to verify single intact buffer delivery
      let body = ''
      for await (const chunk of req) body += chunk.toString('utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(body)
    },
  })

  const res = await mapped.fetch(new Request('http://localhost/api/dsh-remote/write', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  }))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { text: '你好世界🚀远程工作区' })
})

test('connectionRoute propagates aborts and errors on unfinished responses', async () => {
  const preAborted = new AbortController()
  preAborted.abort(new Error('already aborted'))
  const mapped = connectionRoute({
    path: '/dsh-remote/status',
    async handler(_req, res) {
      res.end('ok')
    },
  })
  await assert.rejects(
    () => mapped.fetch(new Request('http://localhost/api/dsh-remote/status', { signal: preAborted.signal })),
    /already aborted/,
  )

  // Mid-flight abort emits close on res and destroys req
  const midAbort = new AbortController()
  let closed = false
  let destroyed = false
  const hanging = connectionRoute({
    path: '/dsh-remote/hang',
    async handler(req, res) {
      res.on('close', () => { closed = true })
      await new Promise((resolve) => {
        midAbort.signal.addEventListener('abort', () => {
          destroyed = req.destroyed
          res.end('aborted')
          resolve()
        })
        midAbort.abort()
      })
    },
  })
  await hanging.fetch(new Request('http://localhost/api/dsh-remote/hang', { signal: midAbort.signal }))
  assert.equal(closed, true)
  assert.equal(destroyed, true)

  // Handler returning without res.end() throws
  const unfinished = connectionRoute({
    path: '/dsh-remote/empty',
    async handler() {},
  })
  await assert.rejects(
    () => unfinished.fetch(new Request('http://localhost/api/dsh-remote/empty')),
    /JSON handler did not finish its response/,
  )
})

test('registerHttpTransports registers webServer and connection.fetch routes and survives partial failures', async (t) => {
  const warnings = []
  const origWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  t.after(() => { console.warn = origWarn })

  const webRegistered = []
  const webDisposed = []
  const fetchRegistered = []
  const fetchDisposed = []
  const cleanups = []

  const services = new Map([
    ['webServer', {
      register(route) {
        webRegistered.push(route.path)
        return () => webDisposed.push(route.path)
      },
    }],
    ['connection', {
      fetch: {
        register(route) {
          if (route.path === '/api/dsh-remote/boom') throw new Error('duplicate route')
          fetchRegistered.push(route.path)
          return () => fetchDisposed.push(route.path)
        },
      },
    }],
  ])

  const ctx = {
    get: (name) => services.get(name),
    inject(names, fn) {
      if (names.every((n) => services.has(n))) {
        fn({
          get: (name) => services.get(name),
          effect(cb) { cleanups.push(cb()) },
        })
      }
    },
  }

  registerHttpTransports(ctx, [
    { kind: 'exact', path: '/dsh-remote/one', handler: async () => {} },
    { kind: 'exact', path: '/bad-prefix', handler: async () => {} },
    { kind: 'exact', path: '/dsh-remote/boom', handler: async () => {} },
    { kind: 'exact', path: '/dsh-remote/two', handler: async () => {} },
  ])

  assert.deepEqual(webRegistered, ['/dsh-remote/one', '/bad-prefix', '/dsh-remote/boom', '/dsh-remote/two'])
  assert.deepEqual(fetchRegistered, ['/api/dsh-remote/one', '/api/dsh-remote/two'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /\/bad-prefix/)
  assert.match(warnings[0], /\/dsh-remote\/boom: duplicate route/)

  for (const dispose of cleanups) await dispose()
  assert.deepEqual(webDisposed, webRegistered)
  assert.deepEqual(fetchDisposed, fetchRegistered)

  // Gracefully skips connection when connection.fetch.register is absent
  let effectCalls = 0
  const legacyCtx = {
    get: () => ({}),
    inject(names, fn) {
      if (names[0] === 'connection') {
        fn({ get: () => ({}), effect: () => { effectCalls++ } })
      }
    },
  }
  registerHttpTransports(legacyCtx, [{ kind: 'exact', path: '/dsh-remote/one', handler: async () => {} }])
  assert.equal(effectCalls, 0)
})
