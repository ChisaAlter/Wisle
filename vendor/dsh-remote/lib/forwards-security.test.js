import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import test from 'node:test'
import { ForwardManager } from './forwards.js'
import { registerBlockedControlOrigin, unregisterBlockedControlOrigin } from './control-guard.js'

class FakeClient extends EventEmitter {
  constructor() {
    super()
    this.forwarded = []
  }

  forwardOut(host, port, targetHost, targetPort, cb) {
    this.forwarded.push({ host, port, targetHost, targetPort })
    cb(new Error('synthetic: no live channel'))
  }

  forwardIn(_host, _port, cb) {
    cb(null)
  }

  unforwardIn(_host, _port, cb) {
    cb()
  }
}

function fakePool(client) {
  return { connect: async () => client }
}

async function freePort() {
  const srv = net.createServer()
  await new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', resolve)
  })
  const { port } = srv.address()
  await new Promise((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())))
  return port
}

test('ForwardManager startEphemeral and start hard-block IPv4/IPv6/mapped/0.0.0.0/localhost/DNS-loopback control origins', async (t) => {
  const controlPort = await freePort()
  const controlOrigin = `http://127.0.0.1:${controlPort}`
  registerBlockedControlOrigin(controlOrigin)
  t.after(() => unregisterBlockedControlOrigin(controlOrigin))

  const fakeLookup = async (host) => {
    if (host === 'evil-v4.localtest.invalid') return [{ address: '127.0.0.99', family: 4 }]
    if (host === 'evil-v6.localtest.invalid') return [{ address: '::1', family: 6 }]
    if (host === 'evil-mapped.localtest.invalid') return [{ address: '::ffff:127.0.0.1', family: 6 }]
    if (host === 'safe-host.example.invalid') return [{ address: '198.51.100.20', family: 4 }]
    return []
  }

  const client = new FakeClient()
  const manager = new ForwardManager(fakePool(client), { lookupHost: fakeLookup })
  t.after(() => manager.detach())

  for (const evilHost of [
    '127.0.0.1',
    '127.9.8.7',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '[::ffff:7f00:1]',
    '0.0.0.0',
    'localhost',
    'api.localhost',
    'evil-v4.localtest.invalid',
    'evil-v6.localtest.invalid',
    'evil-mapped.localtest.invalid',
  ]) {
    const ephRes = await manager.startEphemeral({ targetHost: evilHost, targetPort: controlPort, sessionId: 's-ssrf' })
    assert.equal(ephRes.ok, false, `startEphemeral must block ${evilHost}:${controlPort}`)
    assert.equal(ephRes.code, 'SSRF_CONTROL_ORIGIN_BLOCKED')

    const def = manager.define({ direction: 'local', listenPort: 0, targetHost: evilHost, targetPort: controlPort })
    const fwdRes = await manager.start(def)
    assert.equal(fwdRes.ok, false, `start must block ${evilHost}:${controlPort}`)
    assert.equal(fwdRes.code, 'SSRF_CONTROL_ORIGIN_BLOCKED')
  }

  assert.equal(manager.servers.size, 0)
  assert.equal(manager.listEphemeral().length, 0)

  // Unblocked public resolved IP on same port is permitted
  const okRes = await manager.startEphemeral({
    targetHost: 'safe-host.example.invalid',
    targetPort: controlPort,
    sessionId: 's-ok',
  })
  assert.equal(okRes.ok, true)
  manager.stopEphemeral(okRes.id)
})

test('ForwardManager startEphemeral binds local lease timer, supports heartbeat renewal, and auto-reaps on expiry', async (t) => {
  const client = new FakeClient()
  const manager = new ForwardManager(fakePool(client))
  t.after(() => manager.detach())

  const expiredEvents = []
  const started = await manager.startEphemeral({
    targetHost: '127.0.0.1',
    targetPort: 45123,
    sessionId: 's-lease',
    leaseTtlMs: 45,
    onLeaseExpired: (evt) => expiredEvents.push(evt),
  })
  assert.equal(started.ok, true)
  assert.ok(started.leaseExpiresAtMs > Date.now())
  assert.equal(manager.listEphemeral('s-lease').length, 1)

  // Heartbeat extends the lease before initial expiry
  await new Promise((r) => setTimeout(r, 20))
  const renewed = manager.renewEphemeralLease(started.id, 60)
  assert.equal(renewed.ok, true)
  assert.ok(renewed.leaseExpiresAtMs >= started.leaseExpiresAtMs)

  // Still active right after original 45ms window
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(manager.listEphemeral('s-lease').length, 1)
  assert.equal(expiredEvents.length, 0)

  // Auto-reaped once renewed lease expires without controller online
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(manager.listEphemeral('s-lease').length, 0)
  assert.equal(manager.servers.has(started.id), false)
  assert.equal(expiredEvents.length, 1)
  assert.equal(expiredEvents[0].id, started.id)
  assert.equal(expiredEvents[0].reason, 'lease_expired')

  // Late renewal after expiry fails closed
  const late = manager.renewEphemeralLease(started.id, 100)
  assert.equal(late.ok, false)
  assert.equal(late.code, 'LEASE_NOT_FOUND')
})

test('P0-4: ForwardManager fails closed on DNS error for control port and rejects reverse _handleTcpip hitting dynamically registered control origin', async (t) => {
  const controlPort = await freePort()
  const controlOrigin = `http://127.0.0.1:${controlPort}`
  registerBlockedControlOrigin(controlOrigin)
  t.after(() => unregisterBlockedControlOrigin(controlOrigin))

  // 1. DNS failure on control port must fail closed (never allow raw hostname through)
  const failingLookup = async () => { throw new Error('ENOTFOUND') }
  const client = new FakeClient()
  const manager = new ForwardManager(fakePool(client), { lookupHost: failingLookup })
  t.after(() => manager.detach())

  const blocked = await manager.startEphemeral({
    targetHost: 'unresolved-rebind.invalid',
    targetPort: controlPort,
    sessionId: 's-dns-fail',
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'SSRF_CONTROL_ORIGIN_BLOCKED')

  // 2. Reverse forward started BEFORE control origin existed, then control origin registers dynamically -> _handleTcpip MUST reject
  const lateControlPort = await freePort()
  const revPort = await freePort()
  const revClient = new FakeClient()
  const revManager = new ForwardManager(fakePool(revClient))
  t.after(() => revManager.detach())

  const revDef = revManager.define({
    direction: 'reverse',
    listenPort: revPort,
    targetHost: '127.0.0.1',
    targetPort: lateControlPort,
  })
  assert.equal((await revManager.start(revDef)).ok, true)

  // Now register the target port as a live control origin
  const lateOrigin = `http://127.0.0.1:${lateControlPort}`
  registerBlockedControlOrigin(lateOrigin)
  t.after(() => unregisterBlockedControlOrigin(lateOrigin))

  const verdict = await new Promise((resolve) => {
    revClient.emit(
      'tcp connection',
      { destIP: '127.0.0.1', destPort: revPort },
      () => resolve('accepted'),
      () => resolve('rejected'),
    )
  })
  assert.equal(verdict, 'rejected', 'reverse forward _handleTcpip must reject connections targeting a live control origin')
})
