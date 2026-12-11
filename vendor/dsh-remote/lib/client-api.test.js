import assert from 'node:assert/strict'
import test from 'node:test'
import {
  joinRemotePath,
  parentRemotePath,
  remoteCrumbs,
  remoteFileAddress,
  remoteFileTarget,
  withSessionBody,
  withSessionQuery,
} from '../plugin-src/client/api.js'

test('withSessionQuery appends sessionId with ? or & and URL-encodes it', () => {
  assert.equal(withSessionQuery('/dsh-remote/status', ''), '/dsh-remote/status')
  assert.equal(withSessionQuery('/dsh-remote/status', 'sess-1'), '/dsh-remote/status?sessionId=sess-1')
  assert.equal(withSessionQuery('/dsh-remote/ls?path=%2Fsrv', 'a/b c'), '/dsh-remote/ls?path=%2Fsrv&sessionId=a%2Fb%20c')
})

test('withSessionBody attaches sessionId without mutating the input object', () => {
  const input = { path: '/srv/app' }
  assert.deepEqual(withSessionBody(input, ''), { path: '/srv/app' })
  assert.notEqual(withSessionBody(input, ''), input)
  assert.deepEqual(withSessionBody(input, 'sess-2'), { path: '/srv/app', sessionId: 'sess-2' })
  assert.equal('sessionId' in input, false)
  assert.deepEqual(withSessionBody(null, 'sess-3'), { sessionId: 'sess-3' })
})

test('remoteFileAddress and remoteFileTarget round-trip sessionId and path and reject foreign URLs', () => {
  const addr = remoteFileAddress('sess/1', '/srv/app/my file.md')
  assert.equal(addr, 'dsh-resource://dsh-remote/sess%2F1/%2Fsrv%2Fapp%2Fmy%20file.md')
  assert.deepEqual(remoteFileTarget(addr), { sessionId: 'sess/1', path: '/srv/app/my file.md' })

  const winAddr = remoteFileAddress('s2', 'D:\\Code\\index.js')
  assert.deepEqual(remoteFileTarget(winAddr), { sessionId: 's2', path: 'D:\\Code\\index.js' })

  assert.throws(() => remoteFileTarget('https://example.com/a/b'), /invalid remote resource address/)
  assert.throws(() => remoteFileTarget('dsh-resource://other-plugin/s/p'), /invalid remote resource address/)
})

test('joinRemotePath handles POSIX and Windows display paths', () => {
  assert.equal(joinRemotePath('', 'etc'), '/etc')
  assert.equal(joinRemotePath('/', 'etc'), '/etc')
  assert.equal(joinRemotePath('/srv/app', 'src'), '/srv/app/src')
  assert.equal(joinRemotePath('/srv/app/', 'src'), '/srv/app/src')
  assert.equal(joinRemotePath('D:\\', 'Code'), 'D:\\Code')
  assert.equal(joinRemotePath('D:\\Code\\', 'app'), 'D:\\Code\\app')
})

test('parentRemotePath resolves parent paths for POSIX and Windows and returns null at roots', () => {
  assert.equal(parentRemotePath(''), null)
  assert.equal(parentRemotePath('/'), null)
  assert.equal(parentRemotePath('/srv'), null)
  assert.equal(parentRemotePath('/srv/app/src'), '/srv/app')
  assert.equal(parentRemotePath('D:\\'), null)
  assert.equal(parentRemotePath('D:'), null)
  assert.equal(parentRemotePath('D:\\Code'), 'D:\\')
  assert.equal(parentRemotePath('D:\\Code\\app'), 'D:\\Code')
})

test('remoteCrumbs splits POSIX and Windows paths into navigable segments', () => {
  assert.deepEqual(remoteCrumbs(''), [])
  assert.deepEqual(remoteCrumbs('/srv/app/src'), {
    sep: '/',
    windows: false,
    parts: [
      { name: 'srv', path: '/srv' },
      { name: 'app', path: '/srv/app' },
      { name: 'src', path: '/srv/app/src' },
    ],
  })
  assert.deepEqual(remoteCrumbs('D:\\Code\\app'), {
    sep: '\\',
    windows: true,
    parts: [
      { name: 'D:', path: 'D:\\' },
      { name: 'Code', path: 'D:\\Code' },
      { name: 'app', path: 'D:\\Code\\app' },
    ],
  })
})
