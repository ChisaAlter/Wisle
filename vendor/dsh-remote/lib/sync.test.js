import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadSyncState, pushOneFile, pushTree, saveSyncState, syncTree } from './sync.js'

function tempDir(t, name = 'mirror') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-sync-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const local = path.join(root, 'local')
  fsMkdir(local)
  return { root, local, remote: '/srv/remote' }
}

function fsMkdir(dir) {
  mkdirSync(dir, { recursive: true })
}

function setMtime(file, seconds) {
  const at = new Date(seconds * 1000)
  utimesSync(file, at, at)
}

/** Minimal SFTP double: only the stat/readdir/readFile/writeFile contract sync uses. */
function makeSftp(remoteEntries) {
  const files = new Map(remoteEntries.map((entry) => [entry.path, { ...entry }]))
  return {
    files,
    async readdir(dir) {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`
      const rows = []
      for (const entry of files.values()) {
        if (!entry.path.startsWith(prefix)) continue
        const rest = entry.path.slice(prefix.length)
        const slash = rest.indexOf('/')
        const filename = slash === -1 ? rest : rest.slice(0, slash)
        if (rows.some((row) => row.filename === filename)) continue
        rows.push({
          filename,
          attrs: {
            isDirectory: () => slash !== -1,
            size: entry.size,
            mtime: entry.mtime,
          },
        })
      }
      return rows
    },
    async stat(target) {
      const entry = files.get(target)
      if (!entry) throw new Error(`ENOENT: ${target}`)
      return { size: entry.size, mtime: entry.mtime, isDirectory: () => entry.dir === true }
    },
    async readFile(target) {
      const entry = files.get(target)
      if (!entry) throw new Error(`ENOENT: ${target}`)
      return Buffer.from(entry.body)
    },
    async writeFile(target, body) {
      const mtime = Date.now() / 1000
      files.set(target, { path: target, body: Buffer.from(body), size: Buffer.byteLength(body), mtime })
    },
    async mkdir() {},
  }
}

function localStatAt(file, seconds) {
  setMtime(file, seconds)
  return statSync(file)
}

test('syncTree turns a divergent remote/local change into a conflict and does not write', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'local-new')
  localStatAt(file, 200)
  const sftp = makeSftp([
    { path: `${remote}/a.txt`, body: 'remote-new', size: Buffer.byteLength('remote-new'), mtime: 300 },
  ])
  const state = { 'a.txt': { size: Buffer.byteLength('synced'), mtime: 100 } }
  const { stats } = await syncTree(sftp, remote, local, { state })
  assert.equal(stats.conflicts.length, 1)
  assert.match(stats.conflicts[0].reason, /both-modified/)
  assert.equal(readFileSync(file, 'utf8'), 'local-new')
})

test('syncTree refuses to clobber a local-only edit when the remote is unchanged', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'local-edit')
  localStatAt(file, 200)
  const sftp = makeSftp([
    { path: `${remote}/a.txt`, body: 'synced', size: Buffer.byteLength('synced'), mtime: 100 },
  ])
  const { stats } = await syncTree(sftp, remote, local, {
    state: { 'a.txt': { size: Buffer.byteLength('synced'), mtime: 100 } },
  })
  assert.equal(stats.conflicts.length, 1)
  assert.match(stats.conflicts[0].reason, /local-modified/)
  assert.equal(readFileSync(file, 'utf8'), 'local-edit')
})

test('pushTree reports a both-modified conflict and leaves the remote untouched', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'local-new')
  const sftp = makeSftp([
    { path: `${remote}/a.txt`, body: 'remote-new', size: Buffer.byteLength('remote-new'), mtime: 300 },
  ])
  const { stats } = await pushTree(sftp, local, remote, {
    state: { 'a.txt': { size: Buffer.byteLength('synced'), mtime: 100 } },
  })
  assert.equal(stats.conflicts.length, 1)
  assert.match(stats.conflicts[0].reason, /both-modified/)
  assert.equal(sftp.files.get(`${remote}/a.txt`).body.toString(), 'remote-new')
})

test('pushTree reports a remote-modified conflict when the local side was untouched', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'synced')
  setMtime(file, 100)
  const sftp = makeSftp([
    { path: `${remote}/a.txt`, body: 'remote-new', size: Buffer.byteLength('remote-new'), mtime: 300 },
  ])
  const { stats } = await pushTree(sftp, local, remote, {
    state: { 'a.txt': { size: Buffer.byteLength('synced'), mtime: 100 } },
  })
  assert.equal(stats.conflicts.length, 1)
  assert.match(stats.conflicts[0].reason, /remote-modified/)
  assert.equal(sftp.files.get(`${remote}/a.txt`).body.toString(), 'remote-new')
})

test('pushOneFile returns a conflict instead of overwriting a divergent remote file', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'local-new')
  const sftp = makeSftp([
    { path: `${remote}/a.txt`, body: 'remote-new', size: Buffer.byteLength('remote-new'), mtime: 300 },
  ])
  const result = await pushOneFile(sftp, local, remote, 'a.txt', {
    state: { 'a.txt': { size: Buffer.byteLength('synced'), mtime: 100 } },
  })
  assert.equal(result.status, 'conflict')
  assert.equal(result.reason, 'both-modified')
  assert.equal(sftp.files.get(`${remote}/a.txt`).body.toString(), 'remote-new')
})

test('force is the explicit opt-in that overwrites a conflict', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'local-new')
  const sftp = makeSftp([
    { path: `${remote}/a.txt`, body: 'remote-new', size: Buffer.byteLength('remote-new'), mtime: 300 },
  ])
  const { stats } = await pushTree(sftp, local, remote, {
    force: true,
    state: { 'a.txt': { size: Buffer.byteLength('synced'), mtime: 100 } },
  })
  assert.equal(stats.conflicts.length, 0)
  assert.equal(stats.pushed.length, 1)
  assert.equal(sftp.files.get(`${remote}/a.txt`).body.toString(), 'local-new')
})

test('sync state round-trips atomically and malformed state loads as empty', (t) => {
  const { local } = tempDir(t)
  saveSyncState(local, { 'a.txt': { size: 1, mtime: 1 } })
  assert.deepEqual(loadSyncState(local), { 'a.txt': { size: 1, mtime: 1 } })
  writeFileSync(path.join(local, '.dsh-remote-sync-state.json'), '{broken')
  assert.deepEqual(loadSyncState(local), {})
})

test('syncTree rejects path traversal, drive prefixes, NUL bytes, and remote symlinks', async (t) => {
  const { root, local, remote } = tempDir(t)
  const evilNames = [
    '../escape.txt',
    '..\\escape2.txt',
    'sub/nested.txt',
    'sub\\nested2.txt',
    'C:drive.txt',
    'bad\0null.txt',
    '.',
    '..',
    '',
  ]
  const rawEntries = [
    ...evilNames.map((filename) => ({
      filename,
      attrs: { isDirectory: () => false, isSymbolicLink: () => false, size: 4, mtime: 100 },
    })),
    {
      filename: '../evil-dir',
      attrs: { isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtime: 100 },
    },
    {
      filename: 'sym-by-fn.txt',
      attrs: { isDirectory: () => false, isSymbolicLink: () => true, size: 4, mtime: 100 },
    },
    {
      filename: 'sym-by-mode.txt',
      attrs: { isDirectory: () => false, mode: 0o120777, size: 4, mtime: 100 },
    },
    {
      filename: 'sym-by-lstat.txt',
      attrs: { isDirectory: () => false, isSymbolicLink: () => false, size: 4, mtime: 100 },
    },
    {
      filename: '..good.txt',
      attrs: { isDirectory: () => false, isSymbolicLink: () => false, size: 4, mtime: 100 },
    },
  ]
  const sftp = {
    async readdir(dir) {
      return dir === remote ? rawEntries : []
    },
    async lstat(target) {
      if (target === `${remote}/sym-by-lstat.txt`) {
        return { size: 4, mtime: 100, isDirectory: () => false, isSymbolicLink: () => true }
      }
      return { size: 4, mtime: 100, isDirectory: () => false, isSymbolicLink: () => false }
    },
    async stat() {
      return { size: 4, mtime: 100, isDirectory: () => false }
    },
    async readFile() {
      return Buffer.from('good')
    },
  }

  const { stats } = await syncTree(sftp, remote, local)
  assert.equal(stats.files, 1)
  assert.deepEqual(stats.touched, [`${remote}/..good.txt`])
  assert.equal(readFileSync(path.join(local, '..good.txt'), 'utf8'), 'good')
  assert.equal(existsSync(path.join(root, 'escape.txt')), false)
  assert.equal(existsSync(path.join(root, 'escape2.txt')), false)
  assert.equal(existsSync(path.join(root, 'evil-dir')), false)
  assert.equal(existsSync(path.join(local, 'sym-by-fn.txt')), false)
  assert.equal(existsSync(path.join(local, 'sym-by-mode.txt')), false)
  assert.equal(existsSync(path.join(local, 'sym-by-lstat.txt')), false)
})

test('syncTree refuses to traverse or write through a local symlink or junction', async (t) => {
  const { root, local, remote } = tempDir(t)
  const outside = path.join(root, 'outside')
  fsMkdir(outside)
  symlinkSync(outside, path.join(local, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir')

  const sftp = makeSftp([
    { path: `${remote}/linked-dir/pwned.txt`, body: 'evil', size: 4, mtime: 200 },
    { path: `${remote}/safe.txt`, body: 'safe', size: 4, mtime: 200 },
  ])
  const { stats } = await syncTree(sftp, remote, local)
  assert.equal(existsSync(path.join(outside, 'pwned.txt')), false)
  assert.equal(stats.files, 1)
  assert.equal(readFileSync(path.join(local, 'safe.txt'), 'utf8'), 'safe')
})

function makeCountingSftp(remoteTree, opts = {}) {
  const counts = { readdir: 0, lstat: 0, stat: 0, mkdir: 0, readFile: 0, writeFile: 0 }
  const calls = { readdir: [], lstat: [], stat: [], mkdir: [] }
  const dirs = new Set(opts.dirs || [])
  const files = new Map()
  for (const entry of remoteTree) {
    files.set(entry.path, { ...entry })
    let cur = path.posix.dirname(entry.path)
    while (cur && cur !== '/' && cur !== '.') {
      dirs.add(cur)
      cur = path.posix.dirname(cur)
    }
  }
  const dirEntries = opts.dirEntries || null
  return {
    counts,
    calls,
    dirs,
    files,
    async readdir(dir) {
      counts.readdir++
      calls.readdir.push(dir)
      if (opts.readdirError && opts.readdirError(dir)) {
        throw opts.readdirError(dir)
      }
      if (dirEntries && dirEntries.has(dir)) return dirEntries.get(dir)
      if (!dirs.has(dir)) {
        const err = new Error(`ENOENT: ${dir}`)
        err.code = 2
        throw err
      }
      const prefix = dir.endsWith('/') ? dir : `${dir}/`
      const rows = []
      const seen = new Set()
      for (const d of dirs) {
        if (!d.startsWith(prefix)) continue
        const rest = d.slice(prefix.length)
        if (!rest || rest.includes('/')) continue
        if (seen.has(rest)) continue
        seen.add(rest)
        rows.push({
          filename: rest,
          attrs: {
            mode: 0o040755,
            size: 0,
            mtime: 100,
            isDirectory: () => true,
            isSymbolicLink: () => false,
          },
        })
      }
      for (const entry of files.values()) {
        if (!entry.path.startsWith(prefix)) continue
        const rest = entry.path.slice(prefix.length)
        if (rest.includes('/') || seen.has(rest)) continue
        seen.add(rest)
        rows.push({
          filename: rest,
          attrs: {
            mode: entry.mode !== undefined ? entry.mode : 0o100644,
            size: entry.size,
            mtime: entry.mtime,
            isDirectory: () => false,
            isSymbolicLink: () => entry.symlink === true,
          },
        })
      }
      return rows
    },
    async lstat(target) {
      counts.lstat++
      calls.lstat.push(target)
      if (opts.lstatOverride) return opts.lstatOverride(target)
      const entry = files.get(target)
      if (entry) {
        return {
          mode: entry.lstatMode ?? (entry.symlink ? 0o120777 : 0o100644),
          size: entry.size,
          mtime: entry.mtime,
          isDirectory: () => false,
          isSymbolicLink: () => entry.symlink === true,
        }
      }
      if (dirs.has(target)) {
        return { mode: 0o040755, size: 0, mtime: 100, isDirectory: () => true, isSymbolicLink: () => false }
      }
      throw new Error(`ENOENT: ${target}`)
    },
    async stat(target) {
      counts.stat++
      calls.stat.push(target)
      if (opts.statOverride) return opts.statOverride(target)
      const entry = files.get(target)
      if (!entry) throw new Error(`ENOENT: ${target}`)
      return {
        mode: 0o100644,
        size: entry.targetSize ?? entry.size,
        mtime: entry.targetMtime ?? entry.mtime,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      }
    },
    async readFile(target) {
      counts.readFile++
      const entry = files.get(target)
      if (!entry) throw new Error(`ENOENT: ${target}`)
      return Buffer.from(entry.body)
    },
    async writeFile(target, body) {
      counts.writeFile++
      const mtime = 500
      files.set(target, { path: target, body: Buffer.from(body), size: Buffer.byteLength(body), mtime, mode: 0o100644 })
    },
    async mkdir(dir) {
      counts.mkdir++
      calls.mkdir.push(dir)
      if (dirs.has(dir)) throw new Error(`EEXIST: ${dir}`)
      dirs.add(dir)
    },
  }
}

test('syncTree reuses readdir attrs and skips lstat/stat on unchanged tree and ignored dirs', async (t) => {
  const { local, remote } = tempDir(t)
  fsMkdir(path.join(local, 'src', 'nested'))
  const f1 = path.join(local, 'root.txt')
  const f2 = path.join(local, 'src', 'a.js')
  const f3 = path.join(local, 'src', 'nested', 'b.js')
  writeFileSync(f1, 'hello')
  writeFileSync(f2, 'const a = 1')
  writeFileSync(f3, 'const b = 2')
  setMtime(f1, 100)
  setMtime(f2, 200)
  setMtime(f3, 300)

  const dirEntries = new Map([
    [remote, [
      { filename: 'root.txt', attrs: { mode: 0o100644, size: 5, mtime: 100, isDirectory: () => false, isSymbolicLink: () => false } },
      { filename: 'src', attrs: { mode: 0o040755, size: 0, mtime: 100, isDirectory: () => true, isSymbolicLink: () => false } },
      // Ignored dirs intentionally omit mode to verify isIgnored runs before checkRemoteSymlink.
      { filename: 'node_modules', attrs: { isDirectory: () => true, isSymbolicLink: () => false } },
      { filename: '.git', attrs: { isDirectory: () => true, isSymbolicLink: () => false } },
    ]],
    [`${remote}/src`, [
      { filename: 'a.js', attrs: { mode: 0o100644, size: 11, mtime: 200, isDirectory: () => false, isSymbolicLink: () => false } },
      { filename: 'nested', attrs: { mode: 0o040755, size: 0, mtime: 100, isDirectory: () => true, isSymbolicLink: () => false } },
    ]],
    [`${remote}/src/nested`, [
      { filename: 'b.js', attrs: { mode: 0o100644, size: 11, mtime: 300, isDirectory: () => false, isSymbolicLink: () => false } },
    ]],
  ])
  const sftp = makeCountingSftp([], { dirEntries })
  const state = {
    'root.txt': { size: 5, mtime: 100 },
    'src/a.js': { size: 11, mtime: 200 },
    'src/nested/b.js': { size: 11, mtime: 300 },
  }
  const ignored = new Set(['node_modules', '.git'])
  const { stats } = await syncTree(sftp, remote, local, {
    state,
    isIgnored: (rel, isDir) => isDir && ignored.has(rel),
  })

  assert.equal(stats.files, 0)
  assert.equal(stats.skippedUnchanged, 3)
  assert.equal(stats.conflicts.length, 0)
  assert.equal(sftp.counts.readdir, 3)
  assert.equal(sftp.counts.lstat, 0)
  assert.equal(sftp.counts.stat, 0)
})

test('syncTree falls back to lstat when mode is missing or untrusted and to stat when size/mtime is missing', async (t) => {
  const { local, remote } = tempDir(t)
  const dirEntries = new Map([
    [remote, [
      { filename: 'zero-type-sym.txt', attrs: { mode: 0o000644, size: 4, mtime: 100, isDirectory: () => false, isSymbolicLink: () => false } },
      { filename: 'lstat-error.txt', attrs: { size: 4, mtime: 100, isDirectory: () => false, isSymbolicLink: () => false } },
      { filename: 'missing-size.txt', attrs: { mode: 0o100644, mtime: 100, isDirectory: () => false, isSymbolicLink: () => false } },
      { filename: 'missing-mtime.txt', attrs: { mode: 0o100644, size: 4, isDirectory: () => false, isSymbolicLink: () => false } },
    ]],
  ])
  const sftp = makeCountingSftp([
    { path: `${remote}/missing-size.txt`, body: 'size', size: 4, mtime: 100 },
    { path: `${remote}/missing-mtime.txt`, body: 'time', size: 4, mtime: 100 },
  ], {
    dirEntries,
    lstatOverride(target) {
      if (target.endsWith('/zero-type-sym.txt')) {
        return { mode: 0o120777, size: 4, mtime: 100, isDirectory: () => false, isSymbolicLink: () => true }
      }
      throw new Error('EACCES')
    },
  })

  const { stats } = await syncTree(sftp, remote, local)
  assert.equal(stats.files, 2)
  assert.deepEqual(stats.touched.sort(), [`${remote}/missing-mtime.txt`, `${remote}/missing-size.txt`])
  assert.equal(existsSync(path.join(local, 'zero-type-sym.txt')), false)
  assert.equal(existsSync(path.join(local, 'lstat-error.txt')), false)
  // Only the two untrusted-mode files triggered lstat; trusted-mode files skipped lstat.
  assert.deepEqual(sftp.calls.lstat.sort(), [`${remote}/lstat-error.txt`, `${remote}/zero-type-sym.txt`])
  // Only the two files missing size/mtime triggered stat.
  assert.deepEqual(sftp.calls.stat.sort(), [`${remote}/missing-mtime.txt`, `${remote}/missing-size.txt`])
})

test('pushTree caches existing remote dirs and reuses readdir attrs with zero mkdir/stat on unchanged tree', async (t) => {
  const { local, remote } = tempDir(t)
  fsMkdir(path.join(local, 'src', 'nested'))
  const f1 = path.join(local, 'root.txt')
  const f2 = path.join(local, 'src', 'a.js')
  const f3 = path.join(local, 'src', 'nested', 'b.js')
  writeFileSync(f1, 'hello')
  writeFileSync(f2, 'const a = 1')
  writeFileSync(f3, 'const b = 2')
  setMtime(f1, 100)
  setMtime(f2, 200)
  setMtime(f3, 300)

  const sftp = makeCountingSftp([
    { path: `${remote}/root.txt`, body: 'hello', size: 5, mtime: 100 },
    { path: `${remote}/src/a.js`, body: 'const a = 1', size: 11, mtime: 200 },
    { path: `${remote}/src/nested/b.js`, body: 'const b = 2', size: 11, mtime: 300 },
  ])
  const state = {
    'root.txt': { size: 5, mtime: 100 },
    'src/a.js': { size: 11, mtime: 200 },
    'src/nested/b.js': { size: 11, mtime: 300 },
  }

  const { stats } = await pushTree(sftp, local, remote, { state })
  assert.equal(stats.files, 0)
  assert.equal(stats.skippedUnchanged, 3)
  assert.equal(stats.conflicts.length, 0)
  assert.equal(sftp.counts.readdir, 3)
  assert.equal(sftp.counts.mkdir, 0)
  assert.equal(sftp.counts.stat, 0)
})

test('pushTree skips redundant readdir on newly created dirs and falls back to stat for remote symlinks', async (t) => {
  const { local, remote } = tempDir(t)
  fsMkdir(path.join(local, 'brand-new'))
  const newFile = path.join(local, 'brand-new', 'new.txt')
  writeFileSync(newFile, 'fresh')
  const linkFile = path.join(local, 'link.txt')
  writeFileSync(linkFile, 'synced')
  setMtime(linkFile, 100)

  const sftp = makeCountingSftp([
    // Symlink attrs have link's own size/mtime (1/50), while target stat has 6/100 matching state.
    { path: `${remote}/link.txt`, body: 'synced', size: 1, mtime: 50, targetSize: 6, targetMtime: 100, mode: 0o120777, symlink: true },
  ], { dirs: [remote] })

  const { stats } = await pushTree(sftp, local, remote, {
    state: { 'link.txt': { size: 6, mtime: 100 } },
  })
  assert.equal(stats.files, 1)
  assert.deepEqual(stats.pushed, [`${remote}/brand-new/new.txt`])
  assert.equal(stats.skippedUnchanged, 1)
  // Only root dir needed readdir; newly created brand-new dir skipped readdir.
  assert.deepEqual(sftp.calls.readdir, [remote])
  assert.deepEqual(sftp.calls.mkdir, [`${remote}/brand-new`])
  // One stat for link.txt (symlink fallback) + one post-write stat in uploadAndAlignMtime for new.txt.
  assert.deepEqual(sftp.calls.stat.sort(), [`${remote}/brand-new/new.txt`, `${remote}/link.txt`])
})

test('pushTree dryRun on absent remote subdir plans files without calling mkdir or stat', async (t) => {
  const { local, remote } = tempDir(t)
  fsMkdir(path.join(local, 'newdir', 'deep'))
  writeFileSync(path.join(local, 'newdir', 'deep', 'file.txt'), 'abc')

  const sftp = makeCountingSftp([], { dirs: [] })
  const { stats } = await pushTree(sftp, local, remote, { dryRun: true })
  assert.equal(stats.files, 1)
  assert.deepEqual(stats.pushed, [`${remote}/newdir/deep/file.txt`])
  assert.equal(sftp.counts.mkdir, 0)
  assert.equal(sftp.counts.stat, 0)
  // Only root remoteDir triggered ENOENT readdir; absent subdirs inherited empty state.
  assert.deepEqual(sftp.calls.readdir, [remote])
})

test('pushTree falls back to stat when readdir fails with non-ENOENT error or omits size/mtime', async (t) => {
  const { local, remote } = tempDir(t)
  const file = path.join(local, 'a.txt')
  writeFileSync(file, 'synced')
  setMtime(file, 100)

  const sftpErr = makeCountingSftp([
    { path: `${remote}/a.txt`, body: 'synced', size: 6, mtime: 100 },
  ], {
    readdirError: () => Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }),
  })
  const resErr = await pushTree(sftpErr, local, remote, {
    state: { 'a.txt': { size: 6, mtime: 100 } },
  })
  assert.equal(resErr.stats.skippedUnchanged, 1)
  assert.deepEqual(sftpErr.calls.stat, [`${remote}/a.txt`])

  const sftpIncomplete = makeCountingSftp([
    { path: `${remote}/a.txt`, body: 'synced', size: 6, mtime: 100 },
  ], {
    dirEntries: new Map([[remote, [{ filename: 'a.txt', attrs: { mode: 0o100644 } }]]]),
  })
  const resInc = await pushTree(sftpIncomplete, local, remote, {
    state: { 'a.txt': { size: 6, mtime: 100 } },
  })
  assert.equal(resInc.stats.skippedUnchanged, 1)
  assert.deepEqual(sftpIncomplete.calls.stat, [`${remote}/a.txt`])
})
