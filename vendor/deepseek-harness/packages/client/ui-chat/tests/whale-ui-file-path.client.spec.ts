import { describe, expect, it } from 'vitest'
import {
  MAX_WHALE_UI_FILE_PATH_LENGTH,
  resolveWhaleUiFilePath,
} from '../src/client/chat/whale-ui-file-path.ts'

describe('resolveWhaleUiFilePath', () => {
  it('accepts POSIX relative and absolute paths inside the workspace', () => {
    expect(resolveWhaleUiFilePath('/work/proj', 'src/app.ts')).toEqual({
      ok: true,
      path: '/work/proj/src/app.ts',
      workingDirectory: '/work/proj',
    })
    expect(resolveWhaleUiFilePath('/work/proj/', './src/./nested/file.ts')).toEqual({
      ok: true,
      path: '/work/proj/src/./nested/file.ts',
      workingDirectory: '/work/proj/',
    })
    expect(resolveWhaleUiFilePath('/work/proj', '/work/proj/README.md')).toEqual({
      ok: true,
      path: '/work/proj/README.md',
      workingDirectory: '/work/proj',
    })
  })

  it('accepts Windows paths inside the workspace regardless of separator or drive/root case and rejects outside paths', () => {
    expect(resolveWhaleUiFilePath('C:\\Users\\Alice\\Proj', 'src\\app.ts')).toEqual({
      ok: true,
      path: 'C:\\Users\\Alice\\Proj\\src\\app.ts',
      workingDirectory: 'C:\\Users\\Alice\\Proj',
    })
    expect(resolveWhaleUiFilePath('C:\\Users\\Alice\\Proj', 'c:/users/alice/proj/src/app.ts')).toEqual({
      ok: true,
      path: 'c:/users/alice/proj/src/app.ts',
      workingDirectory: 'C:\\Users\\Alice\\Proj',
    })
    expect(resolveWhaleUiFilePath('C:\\Users\\Alice\\Proj', 'D:\\Users\\Alice\\Proj\\src\\app.ts').ok).toBe(false)
    expect(resolveWhaleUiFilePath('C:\\Users\\Alice\\Proj', 'C:\\Users\\Alice\\Proj2\\src\\app.ts').ok).toBe(false)
  })

  it('rejects paths outside the workspace, traversal segments, .git inside workspace, control chars, oversized, empty, and cwd itself', () => {
    const rejected = [
      '',
      '   ',
      'a'.repeat(MAX_WHALE_UI_FILE_PATH_LENGTH + 1),
      'src/app\u0000.ts',
      'src/app\n.ts',
      'src/app\u007f.ts',
      '../secret.txt',
      'src/../../secret.txt',
      'src\\..\\secret.txt',
      '/work/proj/src/../app.ts',
      '/etc/passwd',
      '/work/proj2/app.ts',
      '.git',
      '.git/config',
      'sub/.git/HEAD',
      'sub\\.GIT\\config',
      '.',
      './',
      './.',
      '/work/proj',
      '/work/proj/',
      '/work/proj/.',
    ]
    for (const candidate of rejected) {
      expect(resolveWhaleUiFilePath('/work/proj', candidate).ok, `expected rejection for ${JSON.stringify(candidate)}`).toBe(false)
    }
    expect(resolveWhaleUiFilePath(undefined, 'src/app.ts').ok).toBe(false)
    expect(resolveWhaleUiFilePath('', 'src/app.ts').ok).toBe(false)
  })

  it('allows .git in a parent directory of the working directory as well as .gitignore and .github files', () => {
    expect(resolveWhaleUiFilePath('/repo/.git/worktrees/feat', 'src/index.ts')).toEqual({
      ok: true,
      path: '/repo/.git/worktrees/feat/src/index.ts',
      workingDirectory: '/repo/.git/worktrees/feat',
    })
    expect(resolveWhaleUiFilePath('/work/proj', '.gitignore').ok).toBe(true)
    expect(resolveWhaleUiFilePath('/work/proj', '.github/workflows/ci.yml').ok).toBe(true)
  })
})
