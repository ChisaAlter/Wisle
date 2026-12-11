import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deleteSecret, getSecret, persistPassword, saveSecret } from './credential.js'

function makeHome(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-cred-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function recorder(result = '') {
  const calls = []
  const run = async (bin, args, input) => {
    calls.push({ bin, args, input })
    return result
  }
  return { calls, run }
}

function assertPasswordOffArgv(calls, password) {
  for (const call of calls) {
    assert.ok(!String(call.bin).includes(password), `bin must not carry the password: ${call.bin}`)
    for (const arg of call.args || []) {
      assert.ok(!String(arg).includes(password), `argv must not carry the password: ${arg}`)
    }
  }
}

test('macOS stores the password through the security -i command stream, never argv', async (t) => {
  const password = "p@ss word'\"with$chars"
  const { calls, run } = recorder()
  const res = await saveSecret('machine-1', password, makeHome(t), { run, platform: 'darwin' })
  assert.equal(res.ok, true)
  assert.equal(res.backend, 'keychain')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].bin, 'security')
  assert.deepEqual(calls[0].args, ['-i'])
  assertPasswordOffArgv(calls, password)
  // The command rides stdin with the password as one quoted token after -w.
  assert.match(calls[0].input, /^add-generic-password -U -s 'dsh-remote' -a 'machine-1' -w /)
  assert.ok(calls[0].input.includes(`p@ss word'"'"'"with$chars`), 'password stays on the stdin command line')
})

test('a newline password cannot ride the security -i stream and falls back cleanly', async (t) => {
  const { calls, run } = recorder()
  const res = await saveSecret('machine-1', 'two\nlines', makeHome(t), { run, platform: 'darwin' })
  assert.equal(res.ok, false)
  assert.equal(calls.length, 0)
  assert.ok(!String(res.error).includes('two\nlines'), 'error must not contain the password')
})

test('Windows DPAPI keeps the password on stdin, not in the powershell command line', async (t) => {
  const password = 'sec ret"pw'
  const home = makeHome(t)
  const { calls, run } = recorder('QzFwaGVy')
  const res = await saveSecret('machine-9', password, home, { run, platform: 'win32' })
  assert.equal(res.ok, true)
  assert.equal(res.backend, 'windows')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].bin, 'powershell')
  assertPasswordOffArgv(calls, password)
  // Fixed script in argv; the password is the stdin payload.
  const command = calls[0].args[calls[0].args.indexOf('-Command') + 1]
  assert.match(command, /ProtectedData.*Protect|Add-Type -AssemblyName System\.Security/)
  assert.ok(!command.includes(password))
  assert.equal(calls[0].input, password)
  assert.equal(readFileSync(path.join(home, 'machine-9.bin'), 'utf8'), 'QzFwaGVy')
})

test('Linux keeps passing the password to secret-tool over stdin (regression)', async (t) => {
  const password = 'lnx-secret'
  const { calls, run } = recorder()
  const res = await saveSecret('machine-2', password, makeHome(t), { run, platform: 'linux' })
  assert.equal(res.ok, true)
  assert.equal(res.backend, 'secret')
  assertPasswordOffArgv(calls, password)
  assert.equal(calls[0].bin, 'secret-tool')
  assert.equal(calls[0].input, `${password}\n`)
})

test('getSecret resolves passwords across darwin, win32, and linux and returns null on missing or error', async (t) => {
  const home = makeHome(t)

  const mac = recorder('mac-pw')
  assert.equal(await getSecret('m 1', home, { run: mac.run, platform: 'darwin' }), 'mac-pw')
  assert.equal(mac.calls[0].bin, 'security')
  assert.deepEqual(mac.calls[0].args, ['find-generic-password', '-s', 'dsh-remote', '-a', 'm_1', '-w'])

  const lnx = recorder('lnx-pw')
  assert.equal(await getSecret('m-2', home, { run: lnx.run, platform: 'linux' }), 'lnx-pw')
  assert.equal(lnx.calls[0].bin, 'secret-tool')
  assert.deepEqual(lnx.calls[0].args, ['lookup', 'service', 'dsh-remote', 'account', 'm-2'])

  // Windows reads .bin ciphertext and runs DPAPI unprotect
  assert.equal(await getSecret('m-win', home, { run: recorder('nope').run, platform: 'win32' }), null)
  writeFileSync(path.join(home, 'm-win.bin'), '   \n', 'utf8')
  assert.equal(await getSecret('m-win', home, { run: recorder('nope').run, platform: 'win32' }), null)
  writeFileSync(path.join(home, 'm-win.bin'), 'QzFwaGVy', 'utf8')
  const win = recorder('win-pw')
  assert.equal(await getSecret('m-win', home, { run: win.run, platform: 'win32' }), 'win-pw')
  assert.equal(win.calls[0].bin, 'powershell')
  assert.match(win.calls[0].args.at(-1), /FromBase64String\('QzFwaGVy'\)/)

  // Command failure or unsupported platform resolves null
  const failRun = async () => { throw new Error('keychain locked') }
  assert.equal(await getSecret('m-1', home, { run: failRun, platform: 'darwin' }), null)
  assert.equal(await getSecret('m-1', home, { run: mac.run, platform: 'freebsd' }), null)
})

test('deleteSecret removes stored secrets across darwin, win32, and linux idempotently', async (t) => {
  const home = makeHome(t)

  const mac = recorder()
  await deleteSecret('m-1', home, { run: mac.run, platform: 'darwin' })
  assert.equal(mac.calls[0].bin, 'security')
  assert.deepEqual(mac.calls[0].args, ['delete-generic-password', '-s', 'dsh-remote', '-a', 'm-1'])

  const lnx = recorder()
  await deleteSecret('m-2', home, { run: lnx.run, platform: 'linux' })
  assert.equal(lnx.calls[0].bin, 'secret-tool')
  assert.deepEqual(lnx.calls[0].args, ['clear', 'service', 'dsh-remote', 'account', 'm-2'])

  // Windows unlinks .bin file and tolerates absent file
  const binPath = path.join(home, 'm-win.bin')
  writeFileSync(binPath, 'cipher', 'utf8')
  await deleteSecret('m-win', home, { platform: 'win32' })
  assert.equal(existsSync(binPath), false)
  await deleteSecret('m-win', home, { platform: 'win32' })

  // Best effort: swallows backend errors
  await deleteSecret('m-1', home, { run: async () => { throw new Error('denied') }, platform: 'linux' })
})

test('persistPassword handles empty, plain, keychain success, and plaintext fallback with warning', async (t) => {
  const home = makeHome(t)

  assert.deepEqual(
    await persistPassword({ backend: 'keychain', machineId: 'm1', password: '', secretsDir: home }),
    { stored: 'none', credentialBackend: 'keychain', password: '', warning: '', error: '' },
  )

  assert.deepEqual(
    await persistPassword({ backend: 'plain', machineId: 'm1', password: 'abc', secretsDir: home }),
    { stored: 'plain', credentialBackend: 'plain', password: 'abc', warning: '', error: '' },
  )

  const saved = await persistPassword({
    backend: 'keychain',
    machineId: 'm1',
    password: 'abc',
    secretsDir: home,
    save: async () => ({ ok: true, backend: 'keychain', error: '' }),
  })
  assert.deepEqual(saved, { stored: 'secret', credentialBackend: 'keychain', password: '', warning: '', error: '' })

  // Keychain returns { ok: false } → falls back to plaintext with warning
  const fallback = await persistPassword({
    backend: 'keychain',
    machineId: 'm1',
    password: 'keep-me-safe',
    secretsDir: home,
    save: async () => ({ ok: false, error: 'keychain locked' }),
  })
  assert.deepEqual(fallback, {
    stored: 'plain',
    credentialBackend: 'plain',
    password: 'keep-me-safe',
    warning: 'secret-store-failed',
    error: 'keychain locked',
  })

  // Keychain throws an error leaking the password → safeReason redacts the password
  const secret = 'S3cr3t!Pass'
  const thrown = await persistPassword({
    backend: 'secret',
    machineId: 'm1',
    password: secret,
    secretsDir: home,
    save: async () => {
      const err = new Error(`Command failed: tool -w ${secret} --end`)
      err.stderr = `stderr also had ${secret}`
      throw err
    },
  })
  assert.equal(thrown.stored, 'plain')
  assert.equal(thrown.password, secret)
  assert.equal(thrown.warning, 'secret-store-failed')
  assert.equal(thrown.error.includes(secret), false, 'safeReason must redact password from thrown error')
  assert.match(thrown.error, /\*\*\*/)
})

test('saveSecret redacts leaked passwords and caps diagnostic length via safeReason', async (t) => {
  const secret = 'TopSecret#99'
  const res = await saveSecret('m-1', secret, makeHome(t), {
    platform: 'linux',
    run: async () => {
      const err = new Error(`failed with ${secret} ` + 'x'.repeat(400))
      err.stderr = `stderr:   ${secret}\n\tdetails`
      err.code = 'EACCES'
      throw err
    },
  })
  assert.equal(res.ok, false)
  assert.equal(res.error.includes(secret), false)
  assert.match(res.error, /^stderr: \*\*\* details failed with \*\*\*/)
  assert.ok(res.error.length <= 300)
})
