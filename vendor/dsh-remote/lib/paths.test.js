import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  assertSafeMirrorReadSource,
  assertSafeMirrorWriteTarget,
  hasGitDirSegment,
  joinRemotePath,
  mkdirRemoteDirs,
  normalizeRemotePath,
  relPathUnder,
  remoteDirname,
  remotePathBase,
  resolveMirrorDownloadPath,
  resolveMirrorLocalPath,
  shortHash,
  shq,
  toDisplayPath,
  toShellPath,
  toSftpPath,
  truncate,
} from './paths.js'

test('shq single-quotes plain text, single quotes, and shell metacharacters verbatim', () => {
  assert.equal(shq('plain'), "'plain'")
  assert.equal(shq(''), "''")
  assert.equal(shq("a'b'c"), "'a'\\''b'\\''c'")
  assert.equal(shq('$(rm -rf /) `id`; echo $HOME | cat && true'), "'$(rm -rf /) `id`; echo $HOME | cat && true'")
  assert.equal(shq(42), "'42'")
})

test('normalizeRemotePath handles POSIX, Windows drive, and UNC paths', () => {
  // POSIX
  assert.equal(normalizeRemotePath('/a/b/../c/./d/'), '/a/c/d')
  assert.equal(normalizeRemotePath('///'), '/')
  assert.equal(normalizeRemotePath('/../../etc/passwd'), '/etc/passwd')
  assert.equal(normalizeRemotePath('rel/path'), '/rel/path')

  // Windows drive
  assert.equal(normalizeRemotePath('D:\\Code\\app\\..\\src\\.\\index.js'), 'D:\\Code\\src\\index.js')
  assert.equal(normalizeRemotePath('C:/Users/alice//docs/'), 'C:\\Users\\alice\\docs')
  assert.equal(normalizeRemotePath('D:'), 'D:\\')
  assert.equal(normalizeRemotePath('D:\\'), 'D:\\')
  assert.equal(normalizeRemotePath('D:\\..\\..'), 'D:\\')

  // Windows UNC
  assert.equal(normalizeRemotePath('\\\\server\\share\\a\\..\\b\\c'), '\\\\server\\share\\b\\c')
  assert.equal(normalizeRemotePath('\\\\server\\share\\'), '\\\\server\\share')
  assert.equal(normalizeRemotePath('\\\\server\\share'), '\\\\server\\share')
  assert.equal(normalizeRemotePath('\\\\server\\share\\..\\..'), '\\\\server\\share')
})

test('joinRemotePath honors the directory separator style', () => {
  assert.equal(joinRemotePath('', 'file.txt'), 'file.txt')
  assert.equal(joinRemotePath('/', 'etc'), '/etc')
  assert.equal(joinRemotePath('/srv/app', 'src'), '/srv/app/src')
  assert.equal(joinRemotePath('/srv/app/', 'src'), '/srv/app/src')
  assert.equal(joinRemotePath('D:\\', 'Code'), 'D:\\Code')
  assert.equal(joinRemotePath('D:\\Code', 'app'), 'D:\\Code\\app')
  assert.equal(joinRemotePath('\\\\server\\share', 'docs'), '\\\\server\\share\\docs')
})

test('remoteDirname returns parent directories for POSIX, Windows drive, and UNC paths', () => {
  assert.equal(remoteDirname('/'), '/')
  assert.equal(remoteDirname('/foo'), '/')
  assert.equal(remoteDirname('/a/b/c'), '/a/b')
  assert.equal(remoteDirname('D:\\'), 'D:\\')
  assert.equal(remoteDirname('D:'), 'D:\\')
  assert.equal(remoteDirname('D:\\Code'), 'D:\\')
  assert.equal(remoteDirname('D:\\Code\\app\\file.txt'), 'D:\\Code\\app')
  assert.equal(remoteDirname('\\\\server\\share'), '\\\\server\\share')
  assert.equal(remoteDirname('\\\\server\\share\\dir\\file.txt'), '\\\\server\\share\\dir')
})

test('mkdirRemoteDirs creates each level best-effort for POSIX and Windows paths', async () => {
  const posixCalls = []
  await mkdirRemoteDirs({
    async mkdir(dir) {
      posixCalls.push(dir)
      if (dir === '/a') throw new Error('EEXIST')
    },
  }, '/a/b/c')
  assert.deepEqual(posixCalls, ['/a', '/a/b', '/a/b/c'])

  const winCalls = []
  await mkdirRemoteDirs({
    async mkdir(dir) {
      winCalls.push(dir)
      if (dir === 'D:\\') throw new Error('EEXIST')
    },
  }, 'D:\\Code\\sub\\deep')
  assert.deepEqual(winCalls, ['D:\\', 'D:\\Code', 'D:\\Code\\sub', 'D:\\Code\\sub\\deep'])
})

test('toSftpPath rewrites Windows drive paths and leaves POSIX and UNC paths intact', () => {
  assert.equal(toSftpPath('/srv/app/file.js'), '/srv/app/file.js')
  assert.equal(toSftpPath('D:\\Code\\app\\file.js'), '/D:/Code/app/file.js')
  assert.equal(toSftpPath('D:\\'), '/D:/')
  assert.equal(toSftpPath('\\\\server\\share\\dir'), '\\\\server\\share\\dir')
})

test('toShellPath converts Windows drives to Git-Bash mounts and UNC to //server/share', () => {
  assert.equal(toShellPath('/srv/app/../bin'), '/srv/bin')
  assert.equal(toShellPath('D:\\Code\\app'), '/d/Code/app')
  assert.equal(toShellPath('D:/Code/app'), '/d/Code/app')
  assert.equal(toShellPath('/D:/Code/app'), '/d/Code/app')
  assert.equal(toShellPath('/d/Code/app'), '/d/Code/app')
  assert.equal(toShellPath('D:'), '/d')
  assert.equal(toShellPath('\\\\server\\share\\sub'), '//server/share/sub')
})

test('toDisplayPath renders Windows paths for windows platform and normalizes POSIX', () => {
  assert.equal(toDisplayPath('/srv/app/../x', 'posix'), '/srv/x')
  assert.equal(toDisplayPath('/D:/Code/app', 'windows'), 'D:\\Code\\app')
  assert.equal(toDisplayPath('/d/Code/app', 'windows'), 'D:\\Code\\app')
  assert.equal(toDisplayPath('/d', 'windows'), 'D:\\')
  assert.equal(toDisplayPath('c:/Users/dev', 'windows'), 'C:\\Users\\dev')
  assert.equal(toDisplayPath('/mnt/data', 'windows'), '/mnt/data')
})

test('remotePathBase extracts basename and falls back to workspace for roots', () => {
  assert.equal(remotePathBase('/srv/app/'), 'app')
  assert.equal(remotePathBase('/'), 'workspace')
  assert.equal(remotePathBase('D:\\Code\\repo\\'), 'repo')
  assert.equal(remotePathBase('D:\\'), 'workspace')
  assert.equal(remotePathBase('\\\\server\\share\\proj'), 'proj')
})

test('relPathUnder computes relative paths and rejects sibling prefixes or escapes', () => {
  assert.equal(relPathUnder('/srv/app', '/srv/app'), '')
  assert.equal(relPathUnder('/srv/app', '/srv/app/src/index.js'), 'src/index.js')
  assert.equal(relPathUnder('/srv/app', '/srv/app-fork/index.js'), null)
  assert.equal(relPathUnder('/srv/app', '/etc/passwd'), null)
  assert.equal(relPathUnder('/', '/a/b'), 'a/b')
  assert.equal(relPathUnder('D:\\Code', 'd:\\Code\\src\\a.js'), 'src/a.js')
  assert.equal(relPathUnder('D:\\Code', 'E:\\Code\\src\\a.js'), null)
})

test('resolveMirrorDownloadPath keeps downloads inside mirrorBase and rejects escapes', () => {
  const base = path.posix.resolve('/mirrors/host/app')
  assert.equal(
    resolveMirrorDownloadPath(path.posix, base, '/srv/app', '/srv/app/src/main.js'),
    '/mirrors/host/app/src/main.js',
  )
  assert.equal(
    resolveMirrorDownloadPath(path.posix, base, 'D:\\Code', 'D:\\Code\\sub\\a.txt'),
    '/mirrors/host/app/sub/a.txt',
  )
  // Workspace root itself resolves to empty relCheck → rejected
  assert.equal(resolveMirrorDownloadPath(path.posix, base, '/srv/app', '/srv/app'), null)
  // Explicit traversal escaping mirror root → rejected
  assert.equal(resolveMirrorDownloadPath(path.posix, base, '/srv/app', '../../etc/passwd'), null)
  // Normalized POSIX path outside workspace falls back safely under mirrorBase
  assert.equal(
    resolveMirrorDownloadPath(path.posix, base, '/srv/app', '/other/file.txt'),
    '/mirrors/host/app/other/file.txt',
  )
  // .git paths are rejected
  assert.equal(resolveMirrorDownloadPath(path.posix, base, '/srv/app', '/srv/app/.git/hooks/pre-commit'), null)
  assert.equal(resolveMirrorDownloadPath(path.posix, base, '/srv/app', '/srv/app/sub/.GIT/config'), null)
})

test('resolveMirrorLocalPath and mirror write/read guards block escapes, .git, and symlinks', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-paths-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mirrorDir = path.join(root, 'mirror')
  const outsideDir = path.join(root, 'outside')
  fs.mkdirSync(mirrorDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideFile = path.join(outsideDir, 'secret.txt')
  fs.writeFileSync(outsideFile, 'top-secret', 'utf8')

  assert.equal(hasGitDirSegment('.git/config'), true)
  assert.equal(hasGitDirSegment('a/.GIT/hooks/pre-commit'), true)
  assert.equal(hasGitDirSegment('src/.gitignore'), false)

  // Lexical resolution accepts relative and absolute in-mirror paths, rejects escapes & .git
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, 'sub/ok.txt'), path.join(mirrorDir, 'sub', 'ok.txt'))
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, path.join(mirrorDir, 'sub', 'ok.txt')), path.join(mirrorDir, 'sub', 'ok.txt'))
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, '../outside/secret.txt'), null)
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, outsideFile), null)
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, mirrorDir), null)
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, '.git/hooks/pre-commit'), null)
  assert.equal(resolveMirrorLocalPath(path, mirrorDir, 'sub/.git/config'), null)

  // Symlink inside mirror pointing outside (dir link, file link, dangling link)
  fs.symlinkSync(outsideDir, path.join(mirrorDir, 'link-dir'))
  fs.symlinkSync(outsideFile, path.join(mirrorDir, 'link-file.txt'))
  fs.symlinkSync(path.join(outsideDir, 'dangling-target.txt'), path.join(mirrorDir, 'dangling-link.txt'))
  fs.mkdirSync(path.join(mirrorDir, 'real-dir'), { recursive: true })
  const insideFile = path.join(mirrorDir, 'real-dir', 'ok.txt')
  fs.writeFileSync(insideFile, 'safe-data', 'utf8')

  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, outsideFile), /mirror/)
  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, '../outside/pwn.txt'), /mirror/)
  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, '.git/hooks/pre-commit'), /mirror|\.git/)
  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, 'link-dir/pwn.txt'), /symlink/)
  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, 'link-file.txt'), /symlink/)
  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, 'dangling-link.txt'), /symlink/)
  assert.throws(() => assertSafeMirrorWriteTarget(fs, path, mirrorDir, 'real-dir'), /directory/)

  const safeTarget = assertSafeMirrorWriteTarget(fs, path, mirrorDir, 'nested/new-file.txt')
  assert.equal(safeTarget, path.join(mirrorDir, 'nested', 'new-file.txt'))

  assert.throws(() => assertSafeMirrorReadSource(fs, path, mirrorDir, outsideFile), /mirror/)
  assert.throws(() => assertSafeMirrorReadSource(fs, path, mirrorDir, '../outside/secret.txt'), /mirror/)
  assert.throws(() => assertSafeMirrorReadSource(fs, path, mirrorDir, '.git/config'), /mirror|\.git/)
  assert.throws(() => assertSafeMirrorReadSource(fs, path, mirrorDir, 'link-dir/secret.txt'), /symlink/)
  assert.throws(() => assertSafeMirrorReadSource(fs, path, mirrorDir, 'link-file.txt'), /symlink/)
  assert.throws(() => assertSafeMirrorReadSource(fs, path, mirrorDir, 'real-dir'), /regular file/)

  const safeSource = assertSafeMirrorReadSource(fs, path, mirrorDir, 'real-dir/ok.txt')
  assert.equal(safeSource.local, insideFile)
  assert.equal(safeSource.stat.size, 9)
})

test('truncate and shortHash behave deterministically', () => {
  assert.equal(truncate('hello', 5), 'hello')
  assert.equal(truncate('hello world', 5), 'hello\n…[truncated: 6 more chars]')
  assert.equal(shortHash('abc'), shortHash('abc'))
  assert.notEqual(shortHash('abc'), shortHash('abd'))
  assert.match(shortHash('some-long-path'), /^[0-9a-z]+$/)
})
