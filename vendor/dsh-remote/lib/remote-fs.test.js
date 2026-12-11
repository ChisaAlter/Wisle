import assert from 'node:assert/strict'
import test from 'node:test'
import {
  listDirStructured,
  listRemoteDrives,
  previewRemoteFile,
  removeRemoteTree,
} from './remote-fs.js'

function makeEntry(filename, { dir = false, symlink = false, size = 0, mtime = 0, mode = 0o100644 } = {}) {
  return {
    filename,
    attrs: {
      size,
      mtime,
      mode,
      isDirectory: () => dir,
      isSymbolicLink: () => symlink,
    },
  }
}

test('listDirStructured classifies dirs, files, and symlinks and skips dot entries', async () => {
  const sftp = {
    async readdir(target) {
      assert.equal(target, '/srv/app')
      return [
        makeEntry('.', { dir: true }),
        makeEntry('..', { dir: true }),
        makeEntry('src', { dir: true, mtime: 100, mode: 0o40755 }),
        makeEntry('README.md', { size: 42, mtime: 200, mode: 0o100644 }),
        makeEntry('link-dir', { symlink: true, size: 7, mtime: 300, mode: 0o120777 }),
        makeEntry('link-file', { symlink: true, size: 8, mtime: 301, mode: 0o120777 }),
        makeEntry('link-broken', { symlink: true, size: 9, mtime: 302, mode: 0o120777 }),
      ]
    },
    async lstat(full) {
      if (full === '/srv/app/link-dir') return { isDirectory: () => true }
      if (full === '/srv/app/link-file') return { isDirectory: () => false }
      throw new Error('ENOENT')
    },
  }

  const out = await listDirStructured(sftp, '/srv/app/../app/')
  assert.equal(out.path, '/srv/app')
  assert.deepEqual(out.items, [
    { type: 'dir', name: 'src', size: 0, mtime: 100, mode: '40755' },
    { type: 'file', name: 'README.md', size: 42, mtime: 200, mode: '100644' },
    { type: 'dir', name: 'link-dir', size: 7, mtime: 300, mode: '120777' },
    { type: 'file', name: 'link-file', size: 8, mtime: 301, mode: '120777' },
    { type: 'symlink', name: 'link-broken', size: 9, mtime: 302, mode: '120777' },
  ])
})

test('listDirStructured returns missing:true on ENOENT and throws on other errors', async () => {
  const missingOut = await listDirStructured({
    async readdir() { throw new Error('No such file or directory') },
  }, '/nope')
  assert.deepEqual(missingOut, { path: '/nope', items: [], missing: true })

  await assert.rejects(
    () => listDirStructured({
      async readdir() { throw new Error('Permission denied') },
    }, '/secret'),
    /browse failed: Permission denied/,
  )
})

test('listRemoteDrives parses fsutil output, falls back to ls -d /[a-z], and handles total failure', async () => {
  const fromFsutil = await listRemoteDrives({
    config: { commandTimeoutMs: 5000 },
    async exec(cmd) {
      assert.match(cmd, /fsutil fsinfo drives/)
      return { stdout: 'D:\\ C:\\ d:\\ Z:\\\r\n' }
    },
  })
  assert.deepEqual(fromFsutil, [
    { name: 'C:\\', path: 'C:\\', type: 'dir', drive: true, size: 0, mtime: 0 },
    { name: 'D:\\', path: 'D:\\', type: 'dir', drive: true, size: 0, mtime: 0 },
    { name: 'Z:\\', path: 'Z:\\', type: 'dir', drive: true, size: 0, mtime: 0 },
  ])

  const calls = []
  const fromFallback = await listRemoteDrives({
    config: {},
    async exec(cmd) {
      calls.push(cmd)
      if (cmd.includes('fsutil')) throw new Error('fsutil not found')
      return { stdout: '/c /e /notdrive\n' }
    },
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(fromFallback.map((d) => d.name), ['C:\\', 'E:\\'])

  const none = await listRemoteDrives({
    config: {},
    async exec() { throw new Error('unavailable') },
  })
  assert.deepEqual(none, [])
})

test('removeRemoteTree unlinks bottom-up, enforces maxFiles, tolerates ENOENT, and rethrows other errors', async () => {
  const ops = []
  const tree = {
    '/root': [makeEntry('.', { dir: true }), makeEntry('..', { dir: true }), makeEntry('sub', { dir: true }), makeEntry('a.txt')],
    '/root/sub': [makeEntry('b.txt'), makeEntry('gone.txt')],
  }
  const sftp = {
    async readdir(dir) { return tree[dir] || [] },
    async unlink(fp) {
      ops.push(`unlink:${fp}`)
      if (fp === '/root/sub/gone.txt') {
        const err = new Error('gone')
        err.code = 'ENOENT'
        throw err
      }
    },
    async rmdir(dir) { ops.push(`rmdir:${dir}`) },
  }
  const removed = await removeRemoteTree(sftp, '/root')
  assert.equal(removed, 4) // b.txt, rmdir /root/sub, a.txt, rmdir /root
  assert.deepEqual(ops, [
    'unlink:/root/sub/b.txt',
    'unlink:/root/sub/gone.txt',
    'rmdir:/root/sub',
    'unlink:/root/a.txt',
    'rmdir:/root',
  ])

  // maxFiles cap stops traversal early
  const capOps = []
  const capped = await removeRemoteTree({
    async readdir(dir) {
      return dir === '/cap' ? [makeEntry('1.txt'), makeEntry('2.txt'), makeEntry('3.txt')] : []
    },
    async unlink(fp) { capOps.push(fp) },
    async rmdir(dir) { capOps.push(dir) },
  }, '/cap', 2)
  assert.equal(capped, 2)
  assert.deepEqual(capOps, ['/cap/1.txt', '/cap/2.txt'])

  // Non-ENOENT unlink error is rethrown
  await assert.rejects(
    () => removeRemoteTree({
      async readdir() { return [makeEntry('locked.txt')] },
      async unlink() {
        const err = new Error('access denied')
        err.code = 'EACCES'
        throw err
      },
      async rmdir() {},
    }, '/locked'),
    /access denied/,
  )
})

test('previewRemoteFile handles text CRLF, range reads via readPartial, fallback slicing, and binary files', async () => {
  // Small text file with CRLF
  const small = await previewRemoteFile({
    async stat() { return { size: 12, mtime: 1234 } },
    async readFile() { return Buffer.from('line1\r\nline2', 'utf8') },
  }, '/srv/a.txt')
  assert.deepEqual(small, {
    ok: true,
    binary: false,
    content: 'line1\nline2',
    truncated: false,
    size: 12,
    mtime: 1234,
  })

  // Oversized file uses readPartial without calling readFile; cap clamps minimum to 1024
  let readPartialArgs = null
  const partial = await previewRemoteFile({
    async stat() { return { size: 5000, mtime: 5678 } },
    async readPartial(target, offset, len) {
      readPartialArgs = [target, offset, len]
      return Buffer.alloc(len, 0x61) // 'a'
    },
    async readFile() { throw new Error('readFile must not be called when readPartial exists') },
  }, '/srv/big.log', { maxBytes: 100 })
  assert.deepEqual(readPartialArgs, ['/srv/big.log', 0, 1024])
  assert.equal(partial.truncated, true)
  assert.equal(partial.binary, false)
  assert.equal(partial.size, 5000)
  assert.match(partial.content, /…\[truncated: 3976 more bytes\]$/)

  // Oversized file falls back to readFile subarray when readPartial is absent
  const fallback = await previewRemoteFile({
    async stat() { return { size: 2048, mtime: 9 } },
    async readFile() { return Buffer.alloc(2048, 0x62) },
  }, '/srv/big2.log', { maxBytes: 1024 })
  assert.equal(fallback.truncated, true)
  assert.ok(fallback.content.startsWith('b'.repeat(1024)))
  assert.match(fallback.content, /…\[truncated: 1024 more bytes\]$/)

  // Binary file detection (NUL byte) returns base64 head capped at 4096 bytes
  const binBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(5000, 0x41)])
  const binary = await previewRemoteFile({
    async stat() { return { size: binBuf.length, mtime: 77 } },
    async readFile() { return binBuf },
  }, '/srv/img.png')
  assert.equal(binary.ok, true)
  assert.equal(binary.binary, true)
  assert.equal(binary.size, binBuf.length)
  assert.equal(binary.mtime, 77)
  assert.equal(binary.truncated, false)
  assert.equal(Buffer.from(binary.head, 'base64').length, 4096)
})
