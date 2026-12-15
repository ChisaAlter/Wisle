/** Official installation targets follow the actual CLI installation and its workspace packages. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { officialBundleTargets } from '../src/official-install-target.ts'

const name = '@deepseek-ai/dsh-subagent-codex'
const version = '0.2.1-alpha.1'

function fixture() {
  const temporary = mkdtempSync(join(tmpdir(), 'official-target-'))
  onTestFinished(() => { rmSync(temporary, { recursive: true, force: true }) })
  const root = realpathSync(temporary)
  const anchor = join(root, 'apps', 'cli', 'package.json')
  mkdirSync(dirname(anchor), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-root' }))
  writeFileSync(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version, dependencies: { '@deepseek-ai/dsh-app-boot': 'workspace:*' } }))
  const directory = join(root, 'packages', 'relocated', 'native-provider')
  mkdirSync(join(directory, 'lib'), { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version, main: 'lib/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(directory, 'lib', 'index.js'), 'export function apply() {}\n')
  writeFileSync(join(directory, 'cordis.patch.yml'), '[]\n')
  return { root, anchor, directory }
}

it('offers an exact prerelease registry target for a packed installation inside a checkout', async () => {
  const { anchor } = fixture()
  writeFileSync(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version, dependencies: { '@deepseek-ai/dsh-app-boot': version } }))
  expect(await officialBundleTargets(anchor, version)(name)).toEqual({ spec: `${name}@${version}`, version })
})

it('keeps an installation without workspace dependencies on the registry path', async () => {
  const { anchor } = fixture()
  writeFileSync(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  expect(await officialBundleTargets(anchor, version)(name)).toEqual({ spec: `${name}@${version}`, version })
})

it('finds the package by manifest name rather than assuming its workspace directory', async () => {
  const { anchor, directory } = fixture()
  expect(await officialBundleTargets(anchor, version)(name)).toEqual({ spec: `link:${directory}`, version })
})

it('shares one workspace snapshot across a listing, but refreshes it on the next listing', async () => {
  const { anchor, directory } = fixture()
  const lookup = officialBundleTargets(anchor, version)
  await lookup(name)
  const file = join(directory, 'package.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), name: 'new-name' }))
  await expect(lookup('new-name')).rejects.toThrow('expected one workspace package')
  expect(await officialBundleTargets(anchor, version)('new-name')).toEqual({ spec: `link:${directory}`, version })
})

it('follows the CLI directory link used by an unpackaged Desktop application', async () => {
  const { root, anchor, directory } = fixture()
  const link = join(root, 'desktop-runtime', 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(dirname(anchor), link, process.platform === 'win32' ? 'junction' : 'dir')
  expect(await officialBundleTargets(join(link, 'package.json'), version)(name)).toEqual({ spec: `link:${directory}`, version })
})

it.each(['missing', 'wrong-name', 'wrong-location'])('refuses a source CLI with a %s workspace root', async (kind) => {
  const { root, anchor } = fixture()
  if (kind === 'missing') rmSync(join(root, 'package.json'))
  if (kind === 'wrong-name') writeFileSync(join(root, 'package.json'), '{"name":"unrelated"}')
  const selected = kind === 'wrong-location' ? join(root, 'package.json') : anchor
  if (kind === 'wrong-location') writeFileSync(selected, readFileSync(anchor))
  await expect(officialBundleTargets(selected, version)(name)).rejects.toThrow('requires its complete workspace checkout')
})

it.each(['missing', 'duplicate'])('refuses a %s workspace package without offering a registry fallback', async (kind) => {
  const { root, anchor, directory } = fixture()
  if (kind === 'missing') rmSync(directory, { recursive: true })
  else {
    const duplicate = join(root, 'packages', 'elsewhere', 'duplicate')
    mkdirSync(duplicate, { recursive: true })
    writeFileSync(join(duplicate, 'package.json'), readFileSync(join(directory, 'package.json')))
  }
  await expect(officialBundleTargets(anchor, version)(name)).rejects.toThrow('expected one workspace package')
})

it.each([
  { version: '0.1.0' }, { private: true }, { dsh: {} },
])('refuses a workspace package with invalid release or bundle metadata: %j', async (changes) => {
  const { anchor, directory } = fixture()
  const file = join(directory, 'package.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...changes }))
  await expect(officialBundleTargets(anchor, version)(name)).rejects.toThrow('must declare a public bundle at DSH version')
})

it.each(['missing-main', 'missing-output', 'directory-output'])('refuses an unbuilt workspace package: %s', async (kind) => {
  const { anchor, directory } = fixture()
  if (kind === 'missing-main') {
    const file = join(directory, 'package.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), main: undefined }))
  } else {
    const output = join(directory, 'lib', 'index.js')
    rmSync(output)
    if (kind === 'directory-output') mkdirSync(output)
  }
  await expect(officialBundleTargets(anchor, version)(name)).rejects.toThrow('run pnpm install and pnpm run build')
})

it.each(['missing', 'directory'])('refuses an unavailable bundle patch: %s', async (kind) => {
  const { anchor, directory } = fixture()
  const patch = join(directory, 'cordis.patch.yml')
  rmSync(patch)
  if (kind === 'directory') mkdirSync(patch)
  await expect(officialBundleTargets(anchor, version)(name)).rejects.toThrow('bundle patch')
})

it('ignores an unrelated corrupted workspace package.json when indexing official targets', async () => {
  const { root, anchor, directory } = fixture()
  const broken = join(root, 'packages', 'other', 'broken')
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, 'package.json'), '{not-valid-json')
  expect(await officialBundleTargets(anchor, version)(name)).toEqual({ spec: `link:${directory}`, version })
})

it('does not retain a rejected workspace index promise across subsequent lookups', async () => {
  const { anchor, directory } = fixture()
  let attempts = 0
  const lookup = officialBundleTargets(anchor, version, async () => {
    attempts += 1
    if (attempts === 1) throw new Error('transient workspace index failure')
    const file = join(directory, 'package.json')
    return new Map([[name, [{ file, manifest: JSON.parse(readFileSync(file, 'utf8')) }]]])
  })
  await expect(lookup(name)).rejects.toThrow('transient workspace index failure')
  expect(await lookup(name)).toEqual({ spec: `link:${directory}`, version })
  expect(attempts).toBe(2)
})
