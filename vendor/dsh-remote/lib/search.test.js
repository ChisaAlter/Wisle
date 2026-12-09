import assert from 'node:assert/strict'
import test from 'node:test'
import { matchGlob, searchRemote, searchTree, searchViaShell } from './search.js'

function makeFileEntry(filename) {
  return { filename, attrs: { isDirectory: () => false } }
}

function makeDirEntry(filename) {
  return { filename, attrs: { isDirectory: () => true } }
}

function makeFakeSftp(dirs, files) {
  return {
    async readdir(dir) {
      if (!(dir in dirs)) throw new Error('ENOENT')
      return dirs[dir]
    },
    async stat(fp) {
      if (!(fp in files)) throw new Error('ENOENT')
      return { size: files[fp].length }
    },
    async readFile(fp) {
      if (!(fp in files)) throw new Error('ENOENT')
      return files[fp]
    },
  }
}

test('matchGlob handles *, **, ?, and regex metacharacters', () => {
  assert.equal(matchGlob('index.js', '*.js'), true)
  assert.equal(matchGlob('dir/index.js', '*.js'), false)
  assert.equal(matchGlob('dir/index.js', '**.js'), true)
  assert.equal(matchGlob('a1.ts', 'a?.ts'), true)
  assert.equal(matchGlob('a12.ts', 'a?.ts'), false)
  assert.equal(matchGlob('file(1)+[v2].txt', 'file(1)+[v2].txt'), true)
  assert.equal(matchGlob('file1+v2.txt', 'file(1)+[v2].txt'), false)
})

test('searchTree skips binary files, respects glob/ignore/maxScanBytes, and includes contextLines', async () => {
  const sftp = makeFakeSftp(
    {
      '/repo': [
        makeDirEntry('.'),
        makeDirEntry('..'),
        makeDirEntry('node_modules'),
        makeDirEntry('src'),
        makeFileEntry('README.md'),
        makeFileEntry('logo.bin'),
        makeFileEntry('huge.js'),
      ],
      '/repo/node_modules': [makeFileEntry('skip.js')],
      '/repo/src': [makeFileEntry('app.js')],
    },
    {
      '/repo/README.md': Buffer.from('needle in readme\n', 'utf8'),
      '/repo/logo.bin': Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]),
      '/repo/huge.js': Buffer.from('needle ' + 'x'.repeat(200), 'utf8'),
      '/repo/node_modules/skip.js': Buffer.from('needle in ignored dir\n', 'utf8'),
      '/repo/src/app.js': Buffer.from('line1\r\nneedle here\r\nline3\r\nline4\r\n', 'utf8'),
    },
  )

  const res = await searchTree(sftp, '/repo', {
    regex: /needle/,
    glob: '*.js',
    contextLines: 1,
    maxScanBytes: 64,
    isIgnored: (name, isDir) => isDir && name === 'node_modules',
  })

  assert.equal(res.truncated, false)
  assert.deepEqual(res.matches, [
    { path: '/repo/src/app.js', line: 1, text: 'line1' },
    { path: '/repo/src/app.js', line: 2, text: 'needle here' },
    { path: '/repo/src/app.js', line: 3, text: 'line3' },
  ])
  // Only src/app.js and huge.js matched *.js (README.md and logo.bin filtered by glob; node_modules ignored)
  assert.equal(res.scanned, 2)

  // Verify binary file is skipped even without glob filter
  const noGlob = await searchTree(sftp, '/repo', {
    regex: /needle/,
    maxScanBytes: 1024,
    isIgnored: (name, isDir) => isDir && name === 'node_modules',
  })
  assert.equal(noGlob.matches.some((m) => m.path.endsWith('logo.bin')), false)
  assert.equal(noGlob.matches.some((m) => m.path.endsWith('README.md')), true)
})

test('searchTree enforces maxMatches, maxFiles, and maxDepth caps', async () => {
  const sftp = makeFakeSftp(
    {
      '/root': [makeDirEntry('deep'), makeFileEntry('a.txt'), makeFileEntry('b.txt')],
      '/root/deep': [makeFileEntry('c.txt')],
    },
    {
      '/root/a.txt': Buffer.from('hit 1\nhit 2\nhit 3\n', 'utf8'),
      '/root/b.txt': Buffer.from('hit 4\n', 'utf8'),
      '/root/deep/c.txt': Buffer.from('hit deep\n', 'utf8'),
    },
  )

  const byMatches = await searchTree(sftp, '/root', { regex: /hit/, maxMatches: 2 })
  assert.equal(byMatches.truncated, true)
  assert.equal(byMatches.matches.length, 2)

  const byFiles = await searchTree(sftp, '/root', { regex: /hit/, maxFiles: 1 })
  assert.equal(byFiles.truncated, true)
  assert.equal(byFiles.scanned, 1)

  const byDepth = await searchTree(sftp, '/root', { regex: /hit deep/, maxDepth: 0 })
  assert.equal(byDepth.matches.length, 0)
})

test('searchViaShell quotes pattern, rootDir, and glob via shq and handles exit codes', async () => {
  const scripts = []
  const pool = {
    async exec(script) {
      scripts.push(script)
      return {
        code: 0,
        stdout: '/srv/a.js:10:const x = 1\n/srv/b.js:20:const y = 2\n',
        stderr: '',
      }
    },
  }

  const res = await searchViaShell(pool, "/srv/my'dir/$(id)", {
    pattern: "foo'; rm -rf / #",
    glob: "*.js';echo pwn",
    ignoreCase: false,
    contextLines: 2,
    maxMatches: 1,
  })
  assert.equal(scripts.length, 1)
  assert.ok(scripts[0].includes("'foo'\\''" + "; rm -rf / #'"))
  assert.ok(scripts[0].includes("'/srv/my'\\''dir/$(id)'"))
  assert.ok(scripts[0].includes("--glob '*.js'\\'';echo pwn'"))
  assert.ok(scripts[0].includes("--include='*.js'\\'';echo pwn'"))
  assert.ok(scripts[0].includes(' -C 2'))
  assert.equal(scripts[0].includes(' -i'), false)
  assert.equal(res.truncated, true)
  assert.deepEqual(res.matches, [{ path: '/srv/a.js', line: 10, text: 'const x = 1' }])
  assert.equal(res.via, 'grep')

  // Exit code 1 = no matches (not an error)
  const noHits = await searchViaShell({
    async exec() { return { code: 1, stdout: '', stderr: '' } },
  }, '/srv', { pattern: 'absent' })
  assert.deepEqual(noHits.matches, [])
  assert.equal(noHits.truncated, false)

  // Timeout throws
  await assert.rejects(
    () => searchViaShell({
      async exec() { return { code: null, signal: 'TIMEOUT', stdout: '', stderr: '' } },
    }, '/srv', { pattern: 'slow' }),
    /search timed out/,
  )

  // Exit code 127 throws
  await assert.rejects(
    () => searchViaShell({
      async exec() { return { code: 127, stdout: '', stderr: 'no rg or grep' } },
    }, '/srv', { pattern: 'x' }),
    /no rg or grep/,
  )
})

test('searchRemote prefers shell on POSIX, falls back to SFTP on shell failure, and skips shell on Windows', async () => {
  // POSIX fast path
  const posixPool = {
    platform: 'posix',
    async exec() { return { code: 0, stdout: '/srv/a.js:3:hello\n', stderr: 'rg: ok' } },
    async sftp() { throw new Error('sftp should not be called when shell succeeds') },
  }
  const fast = await searchRemote(posixPool, '/srv', { pattern: 'hello', regex: /hello/ })
  assert.equal(fast.via, 'rg')
  assert.deepEqual(fast.matches, [{ path: '/srv/a.js', line: 3, text: 'hello' }])

  // Fallback to SFTP walk when shell fails (exit 127)
  const sftp = makeFakeSftp(
    { '/srv': [makeFileEntry('fallback.js')] },
    { '/srv/fallback.js': Buffer.from('hello from sftp\n', 'utf8') },
  )
  const fallbackPool = {
    platform: 'posix',
    async exec() { return { code: 127, stdout: '', stderr: '' } },
    async sftp() { return sftp },
  }
  const fb = await searchRemote(fallbackPool, '/srv', { pattern: 'hello', regex: /hello/ })
  assert.deepEqual(fb.matches, [{ path: '/srv/fallback.js', line: 1, text: 'hello from sftp' }])

  // Windows skips shell completely
  let execCalled = false
  const winPool = {
    platform: 'windows',
    async exec() { execCalled = true; return { code: 0, stdout: '', stderr: '' } },
    async sftp() { return sftp },
  }
  const winRes = await searchRemote(winPool, '/srv', { pattern: 'hello', regex: /hello/ })
  assert.equal(execCalled, false)
  assert.deepEqual(winRes.matches, [{ path: '/srv/fallback.js', line: 1, text: 'hello from sftp' }])
})
