import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { SshPool, resolveAgentSocket } from './pool.js'

function fakeClientFactory(onConnect) {
  return class FakeClient extends EventEmitter {
    connect(opts) {
      queueMicrotask(() => onConnect(this, opts))
    }
    end() {}
  }
}

test('resolveAgentSocket falls back to the Windows OpenSSH named pipe when SSH_AUTH_SOCK is unset', () => {
  assert.equal(resolveAgentSocket({}, 'win32'), '\\\\.\\pipe\\openssh-ssh-agent')
  assert.equal(resolveAgentSocket({ SSH_AUTH_SOCK: '\\\\.\\pipe\\custom-agent' }, 'win32'), '\\\\.\\pipe\\custom-agent')
  assert.equal(resolveAgentSocket({}, 'linux'), '')
  assert.equal(resolveAgentSocket({ SSH_AUTH_SOCK: '/tmp/ssh.sock' }, 'linux'), '/tmp/ssh.sock')
})

test('SshPool uses Windows OpenSSH named pipe when useAgent is true and SSH_AUTH_SOCK is missing', async () => {
  let seenOpts = null
  const pool = new SshPool(
    { host: 'remote.example', port: 22, username: 'alice', useAgent: true, hostKeyMode: 'off' },
    {
      platform: 'win32',
      env: {},
      Client: fakeClientFactory((client, opts) => {
        seenOpts = opts
        client.emit('ready')
      }),
    },
  )
  await pool.connect()
  assert.equal(seenOpts.agent, '\\\\.\\pipe\\openssh-ssh-agent')
  pool.close()
})

test('SshPool replies to keyboard-interactive prompts with passwordResolver secret when config.password is empty', async () => {
  let responses = null
  const pool = new SshPool(
    { host: 'remote.example', port: 22, username: 'alice', password: '', keyboardInteractive: true, hostKeyMode: 'off' },
    {
      Client: fakeClientFactory((client) => {
        client.emit('keyboard-interactive', 'PAM', '', 'en', [{ prompt: 'Password: ', echo: false }], (ans) => {
          responses = ans
          client.emit('ready')
        })
      }),
    },
  )
  pool.passwordResolver = async () => 'keychain-secret-123'
  await pool.connect()
  assert.deepEqual(responses, ['keychain-secret-123'])
  pool.close()
})

test('SshPool reuses a single healthy SFTP subsystem per connection and clears on end/close/error', async () => {
  let sftpOpens = 0
  const sftpInstances = []
  const pool = new SshPool(
    { host: 'remote.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000 },
    {
      Client: fakeClientFactory((client) => {
        client.sftp = (cb) => {
          sftpOpens++
          const inst = new EventEmitter()
          inst.endCalled = 0
          inst.end = () => { inst.endCalled++ }
          inst.readdir = (dir, done) => done(null, [{ filename: dir }])
          sftpInstances.push(inst)
          queueMicrotask(() => cb(null, inst))
        }
        client.emit('ready')
      }),
    },
  )

  const [a, b, c] = await Promise.all([pool.sftp(), pool.sftp(), pool.sftp()])
  assert.equal(sftpOpens, 1)
  assert.equal(a, b)
  assert.equal(b, c)

  const d = await pool.sftp()
  assert.equal(sftpOpens, 1)
  assert.equal(d, a)

  // SFTP subsystem closes -> next sftp() opens a fresh one without opening 20 sessions
  sftpInstances[0].emit('close')
  const e = await pool.sftp()
  assert.equal(sftpOpens, 2)
  assert.notEqual(e, a)

  // Error on SFTP subsystem also invalidates cache
  sftpInstances[1].emit('error', new Error('channel error'))
  const f = await pool.sftp()
  assert.equal(sftpOpens, 3)
  assert.notEqual(f, e)

  pool.close()
  assert.equal(sftpInstances[2].endCalled, 1)
})

test('SshPool.exec rejects stale probes across target switches while retrying same-target transient channel failures', async () => {
  const executed = []
  let failOnceOnHostA = true
  let releaseConnectA = null
  const pool = new SshPool(
    { host: 'host-a.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client, opts) => {
        const host = opts.host
        client.exec = (cmd, _execOpts, cb) => {
          executed.push({ host, cmd })
          if (host === 'host-a.example' && cmd === 'echo transient' && failOnceOnHostA) {
            failOnceOnHostA = false
            return queueMicrotask(() => cb(new Error('Channel open failure: open failed')))
          }
          const stream = new EventEmitter()
          stream.stderr = new EventEmitter()
          queueMicrotask(() => {
            stream.emit('data', Buffer.from(`ok:${host}:${cmd}\n`))
            stream.emit('close', 0, null)
          })
          cb(null, stream)
        }
        if (host === 'host-a.example' && releaseConnectA === 'hold') {
          releaseConnectA = () => client.emit('ready')
          return
        }
        client.emit('ready')
      }),
    },
  )

  // 1) Transient channel-open failure on the SAME target invalidates socket without bumping targetEpoch and retries cleanly.
  const transientRes = await pool.exec('echo transient')
  assert.equal(transientRes.code, 0)
  assert.match(transientRes.stdout, /ok:host-a\.example:echo transient/)

  // 2) Switching target mid-detect/connect rejects in-flight exec and never dispatches onto host-b.
  pool.close()
  pool.platform = 'unknown'
  releaseConnectA = 'hold'
  const staleExec = pool.exec('echo stale-probe')
  await new Promise((r) => setTimeout(r, 15))
  pool.setTarget({ host: 'host-b.example', port: 22, username: 'alice', password: 'pw' })
  if (typeof releaseConnectA === 'function') releaseConnectA()
  await assert.rejects(() => staleExec, /ssh target changed during (?:exec|connect)/)

  // Host B itself works normally after rejecting Host A's stale probe.
  const hostBRes = await pool.exec('echo fresh-b')
  assert.equal(hostBRes.code, 0)
  assert.equal(executed.some((entry) => entry.host === 'host-b.example' && entry.cmd === 'echo stale-probe'), false)
  assert.equal(executed.some((entry) => entry.host === 'host-b.example' && entry.cmd === 'echo fresh-b'), true)
  pool.close()
})

test('SshPool.sftp retries onto replacement client on same-target reconnect without misreporting target change', async () => {
  let connIdx = 0
  let releaseOldSftp = null
  const endCalls = []
  const pool = new SshPool(
    { host: 'same.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client) => {
        const idx = ++connIdx
        client.end = () => { endCalls.push(idx) }
        client.exec = (cmd, _execOpts, cb) => {
          if (idx === 1 && cmd === 'echo trigger-reconnect') {
            return queueMicrotask(() => cb(new Error('Channel open failure: open failed')))
          }
          const stream = new EventEmitter()
          stream.stderr = new EventEmitter()
          queueMicrotask(() => {
            stream.emit('data', Buffer.from(`ok:${idx}\n`))
            stream.emit('close', 0, null)
          })
          cb(null, stream)
        }
        client.sftp = (cb) => {
          if (idx === 1) {
            releaseOldSftp = () => cb(new Error('Channel open failure: open failed'))
            return
          }
          const inst = new EventEmitter()
          inst.end = () => {}
          inst.readdir = (dir, done) => done(null, [{ filename: `${dir}:${idx}` }])
          queueMicrotask(() => cb(null, inst))
        }
        client.emit('ready')
      }),
    },
  )

  await pool.connect()
  const pSftp = pool.sftp()
  await new Promise((r) => setTimeout(r, 10))
  const execRes = await pool.exec('echo trigger-reconnect')
  assert.equal(execRes.code, 0)
  assert.equal(connIdx, 2)

  // Now the stalled client #1 SFTP fails after client #2 is already live on the same target.
  releaseOldSftp()
  const sftp = await pSftp
  const entries = await sftp.readdir('/work')
  assert.equal(entries[0].filename, '/work:2')
  // Client #2 must NOT have been invalidated by client #1's delayed error.
  assert.equal(connIdx, 2)
  assert.equal(endCalls.includes(2), false)
  pool.close()
})

test('concurrent exec on Windows waits for Git Bash detection before running raw commands', async () => {
  const ran = []
  let releaseWhereBash = null
  const pool = new SshPool(
    { host: 'win.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client) => {
        client.exec = (cmd, _execOpts, cb) => {
          const stream = new EventEmitter()
          stream.stderr = new EventEmitter()
          let stdinText = ''
          stream.end = (chunk) => {
            stdinText = String(chunk || '')
            ran.push({ cmd, stdinText })
            stream.emit('data', Buffer.from(`ran:${stdinText}\n`))
            stream.emit('close', 0, null)
          }
          stream.destroy = () => {}
          if (cmd === 'cmd /c ver') {
            ran.push({ cmd })
            queueMicrotask(() => {
              stream.emit('data', Buffer.from('Microsoft Windows [Version 10.0.22631]\r\n'))
              stream.emit('close', 0, null)
            })
            return cb(null, stream)
          }
          if (cmd === 'cmd /c where bash') {
            ran.push({ cmd })
            releaseWhereBash = () => {
              stream.emit('data', Buffer.from('C:\\Program Files\\Git\\bin\\bash.exe\r\n'))
              stream.emit('close', 0, null)
            }
            return cb(null, stream)
          }
          if (/ -c "uname -s"$/.test(cmd)) {
            queueMicrotask(() => {
              stream.emit('data', Buffer.from('MINGW64_NT-10.0-22631\n'))
              stream.emit('close', 0, null)
            })
            return cb(null, stream)
          }
          cb(null, stream)
        }
        client.emit('ready')
      }),
    },
  )

  const p1 = pool.exec('ls -la')
  await new Promise((r) => setTimeout(r, 15))
  const p2 = pool.exec('pwd')
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(ran.some((item) => item.cmd === 'pwd'), false)

  releaseWhereBash()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.match(r1.stdout, /ran:ls -la/)
  assert.match(r2.stdout, /ran:pwd/)
  assert.deepEqual(
    ran.filter((item) => item.stdinText).map((item) => ({ cmd: item.cmd, stdinText: item.stdinText })),
    [
      { cmd: '"C:\\Program Files\\Git\\bin\\bash.exe" -s', stdinText: 'ls -la' },
      { cmd: '"C:\\Program Files\\Git\\bin\\bash.exe" -s', stdinText: 'pwd' },
    ],
  )
  pool.close()
})

test('Windows remote skips the WSL bash launcher from `where bash` and picks the MSYS Git Bash', async () => {
  const probed = []
  const pool = new SshPool(
    { host: 'win-wsl.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client) => {
        client.exec = (cmd, _execOpts, cb) => {
          const stream = new EventEmitter()
          stream.stderr = new EventEmitter()
          stream.end = () => {}
          stream.destroy = () => {}
          const answer = (stdout, code = 0) => queueMicrotask(() => {
            if (stdout) stream.emit('data', Buffer.from(stdout))
            stream.emit('close', code, null)
          })
          if (cmd === 'cmd /c ver') answer('Microsoft Windows [Version 10.0.22631]\r\n')
          else if (cmd === 'cmd /c where bash') {
            answer('C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe\r\nC:\\Program Files\\Git\\bin\\bash.exe\r\n')
          } else if (/ -c "uname -s"$/.test(cmd)) {
            probed.push(cmd)
            // WSL launcher stub (no distro): non-zero exit, UTF-16 noise, never an MSYS uname.
            if (cmd.includes('WindowsApps')) answer('\u0002\u0000L\u0000i\u0000n\u0000u\u0000x\u0000', 1)
            else answer('MINGW64_NT-10.0-22631\n')
          } else answer('')
          cb(null, stream)
        }
        client.emit('ready')
      }),
    },
  )

  await pool.detect()
  assert.equal(pool.platform, 'windows')
  assert.equal(pool.shellMode, 'git-bash')
  assert.equal(pool.gitBashPath, 'C:\\Program Files\\Git\\bin\\bash.exe')
  assert.equal(probed.length, 2, 'every `where bash` hit is verified as an MSYS shell before use')
  pool.close()
})
test('SshPool.sftp reuses healthy c2 subsystem when c1 sftp fails late and shares one c2 sftp after invalidate', async () => {
  let connIdx = 0
  let releaseOldSftp = null
  const sftpCallsByClient = new Map()
  const pool = new SshPool(
    { host: 'sftp-reuse.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client) => {
        const idx = ++connIdx
        sftpCallsByClient.set(idx, 0)
        client.sftp = (cb) => {
          sftpCallsByClient.set(idx, sftpCallsByClient.get(idx) + 1)
          if (idx === 1) {
            releaseOldSftp = () => cb(new Error('Channel open failure: open failed'))
            return
          }
          const inst = new EventEmitter()
          inst.end = () => {}
          inst.readdir = (dir, done) => done(null, [{ filename: `${dir}:${idx}` }])
          queueMicrotask(() => cb(null, inst))
        }
        client.emit('ready')
      }),
    },
  )

  await pool.connect()
  const pFromC1 = pool.sftp()
  await new Promise((r) => setTimeout(r, 10))
  pool.invalidate()
  const [pConcurrentA, pConcurrentB] = [pool.sftp(), pool.sftp()]
  const [sftpA, sftpB] = await Promise.all([pConcurrentA, pConcurrentB])
  assert.equal(sftpA, sftpB)
  assert.equal(sftpCallsByClient.get(2), 1)

  // c1's late failure resolves c2's already-healthy channel without opening a second sftp on c2.
  releaseOldSftp()
  const sftpFromC1 = await pFromC1
  assert.equal(sftpFromC1, sftpA)
  assert.equal(sftpCallsByClient.get(2), 1)
  const entries = await sftpA.readdir('/data')
  assert.equal(entries[0].filename, '/data:2')
  pool.close()
})

test('concurrent SshPool.sftp during post-invalidate reconnect opens only one subsystem', async () => {
  let connIdx = 0
  let releaseReady2 = null
  let c2SftpCalls = 0
  const pool = new SshPool(
    { host: 'sftp-inflight.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client) => {
        const idx = ++connIdx
        client.sftp = (cb) => {
          c2SftpCalls += 1
          const inst = new EventEmitter()
          inst.end = () => {}
          queueMicrotask(() => cb(null, inst))
        }
        if (idx === 1) {
          client.emit('ready')
        } else {
          releaseReady2 = () => client.emit('ready')
        }
      }),
    },
  )

  await pool.connect()
  pool.invalidate()
  const p1 = pool.sftp()
  const p2 = pool.sftp()
  assert.equal(p1, p2)
  await new Promise((r) => setTimeout(r, 10))
  releaseReady2()
  const [s1, s2] = await Promise.all([p1, p2])
  assert.equal(s1, s2)
  assert.equal(c2SftpCalls, 1)
  pool.close()
})

test('SshPool.sftp discards late c1 success after replacement without resolving undefined and fulfills via c2', async () => {
  let connectCount = 0
  let cb1 = null
  let sftp1EndCalls = 0
  let c2SftpCalls = 0
  const sftp2 = new EventEmitter()
  sftp2.realpath = (_p, cb) => cb(null, '/work:2')
  sftp2.end = () => {}

  const pool = new SshPool(
    { host: 'remote.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000 },
    {
      Client: fakeClientFactory((client) => {
        connectCount++
        const idx = connectCount
        client.sftp = (cb) => {
          if (idx === 1) {
            cb1 = cb
            return
          }
          c2SftpCalls++
          queueMicrotask(() => cb(null, sftp2))
        }
        client.emit('ready')
      }),
    },
  )

  await pool.connect()
  const pFromC1 = pool.sftp()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(typeof cb1, 'function')

  pool.invalidate()
  await pool.connect()

  const sftp1 = new EventEmitter()
  sftp1.end = () => { sftp1EndCalls++ }
  cb1(null, sftp1)

  const resolved = await pFromC1
  assert.equal(typeof resolved?.realpath, 'function')
  assert.equal(await resolved.realpath('/x'), '/work:2')
  assert.equal(sftp1EndCalls, 1)
  assert.equal(c2SftpCalls, 1)

  const reused = await pool.sftp()
  assert.equal(reused, resolved)
  assert.equal(c2SftpCalls, 1)
  pool.close()
})

test('SshPool.sftp settles the outer promise cleanly without unhandledRejection when replacement client.sftp throws synchronously', async () => {
  let connectCount = 0
  let cb1 = null
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    const pool = new SshPool(
      { host: 'remote.example', port: 22, username: 'alice', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000 },
      {
        Client: fakeClientFactory((client) => {
          connectCount++
          const idx = connectCount
          client.sftp = (cb) => {
            if (idx === 1) {
              cb1 = cb
              return
            }
            throw new Error('Not connected')
          }
          client.emit('ready')
        }),
      },
    )

    await pool.connect()
    const pFromC1 = pool.sftp()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(typeof cb1, 'function')

    pool.invalidate()
    await pool.connect()

    const sftp1 = new EventEmitter()
    sftp1.end = () => {}
    cb1(null, sftp1)

    await assert.rejects(pFromC1, /Not connected/)
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(unhandled.length, 0)
    pool.close()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('SshPool.shell opens interactive PTY, quotes cwd cd, forwards I/O/resize/pause/resume, and closes on pool.close', async () => {
  let shellOpts = null
  const written = []
  const resizes = []
  let paused = 0
  let resumed = 0
  let ended = 0
  let activeStream = null

  const pool = new SshPool(
    { host: 'gpu-node.example', port: 22, username: 'dev', password: 'pw', hostKeyMode: 'off' },
    {
      Client: fakeClientFactory((client) => {
        client.shell = (opts, cb) => {
          shellOpts = opts
          const stream = new EventEmitter()
          stream.write = (data) => { written.push(String(data)) }
          stream.setWindow = (rows, cols) => { resizes.push({ rows, cols }) }
          stream.pause = () => { paused += 1 }
          stream.resume = () => { resumed += 1 }
          stream.end = () => { ended += 1 }
          stream.close = () => { ended += 1 }
          activeStream = stream
          queueMicrotask(() => cb(null, stream))
        }
        client.emit('ready')
      }),
    },
  )

  const received = []
  const exits = []
  const handle = await pool.shell({ cols: 100, rows: 32, cwd: "/srv/my'repo" })
  handle.onData((chunk) => received.push(chunk))
  handle.onExit((code) => exits.push(code))

  assert.deepEqual(shellOpts, { cols: 100, rows: 32, term: 'xterm-256color' })
  assert.equal(written[0], "cd '/srv/my'\\''repo'\n")

  handle.write('ls -la\n')
  assert.equal(written[1], 'ls -la\n')

  handle.resize(132, 40)
  assert.deepEqual(resizes, [{ rows: 40, cols: 132 }])

  handle.pause()
  handle.resume()
  assert.equal(paused, 1)
  assert.equal(resumed, 1)

  activeStream.emit('data', Buffer.from('hello from remote\r\n'))
  assert.deepEqual(received, ['hello from remote\r\n'])

  pool.close()
  assert.ok(ended >= 1, 'pool.close must tear down active SSH shell channels')

  activeStream.emit('close', 0)
  assert.deepEqual(exits, [0])
})

test('SshPool.exec pipes opts.stdin to the SSH exec channel and closes stdin', async () => {
  const stdinChunks = []
  let stdinEnded = false
  let seenCmd = ''

  const pool = new SshPool(
    { host: 'gpu-node.example', port: 22, username: 'dev', password: 'pw', hostKeyMode: 'off', commandTimeoutMs: 5000, maxOutputChars: 10000 },
    {
      Client: fakeClientFactory((client) => {
        client.exec = (cmd, _opts, cb) => {
          const stream = new EventEmitter()
          stream.stderr = new EventEmitter()
          stream.write = (data) => { stdinChunks.push(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) }
          if (cmd === 'cmd /c ver' || cmd === 'uname -s') {
            stream.end = () => {}
            queueMicrotask(() => {
              cb(null, stream)
              queueMicrotask(() => {
                if (cmd === 'uname -s') stream.emit('data', Buffer.from('Linux\n'))
                stream.emit('close', cmd === 'uname -s' ? 0 : 127)
              })
            })
            return
          }
          seenCmd = cmd
          stream.end = (data) => {
            if (data !== undefined) {
              stdinChunks.push(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
            }
            stdinEnded = true
            queueMicrotask(() => {
              stream.emit('data', Buffer.from('applied'))
              stream.emit('close', 0)
            })
          }
          queueMicrotask(() => cb(null, stream))
        }
        client.emit('ready')
      }),
    },
  )

  const res = await pool.exec('git apply --cached -', { stdin: 'diff --git a/a b/a\n' })
  assert.equal(seenCmd, 'git apply --cached -')
  assert.equal(stdinEnded, true)
  assert.deepEqual(stdinChunks, ['diff --git a/a b/a\n'])
  assert.equal(res.code, 0)
  assert.equal(res.stdout, 'applied')
  pool.close()
})

