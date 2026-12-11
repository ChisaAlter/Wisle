'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const sdk = require('./index')

test('@wisle/desktop-sdk exposes only the 5 safe third-party capability helpers', () => {
  const client = sdk.createDesktopClient({
    url: 'http://127.0.0.1:9999',
    token: 'tok-test',
  })
  const methodKeys = Object.keys(client).filter((k) => typeof client[k] === 'function').sort()
  assert.deepEqual(methodKeys, ['confirm', 'htmlPreview', 'readProject', 'readState', 'showSecret'])
  assert.equal('install' in client, false)
  assert.equal('config' in client, false)
  assert.equal('cloudCredentials' in client, false)
  assert.equal('plugin' in client, false)
})

test('@wisle/desktop-sdk sends Bearer token and posts to the expected capability routes', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    const client = sdk.createDesktopClient({
      url: `http://127.0.0.1:${port}`,
      token: 'scoped-plugin-token',
    })

    const preview = await client.htmlPreview({ title: 'Preview', html: '<p>Hello</p>' })
    assert.equal(preview.ok, true)

    const confirm = await client.confirm({ tool: 'note_sync_write', action: 'save', effect: 'local', summary: 'Save note' })
    assert.equal(confirm.ok, true)

    const project = await client.readProject({ action: 'get' })
    assert.equal(project.ok, true)

    assert.equal(seen.length, 3)
    assert.equal(seen[0].url, '/desktop/html-preview')
    assert.equal(seen[0].auth, 'Bearer scoped-plugin-token')
    assert.equal(seen[1].url, '/desktop/confirm')
    assert.equal(seen[2].url, '/desktop/project')
    assert.deepEqual(seen[2].body, { action: 'get' })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
