/** Select Official bundle packages from the running installation without importing provider code. */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { glob, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { bundlePatchPaths, type ProfileManifest } from '@deepseek-ai/dsh-app-boot'

interface WorkspaceManifest extends ProfileManifest {
  main?: string
}

function manifestAt(file: string): WorkspaceManifest {
  return JSON.parse(readFileSync(file, 'utf8')) as WorkspaceManifest
}

/** Enumerate the checkout once per listing, not once per catalog row. Limit
 * outstanding reads so the Host's filesystem pool can still service sessions. */
async function workspaceIndex(root: string) {
  const packages = new Map<string, { file: string; manifest: WorkspaceManifest }[]>()
  const files: string[] = []
  for await (const file of glob('packages/*/*/package.json', { cwd: root })) files.push(file)
  for (let i = 0; i < files.length; i += 8) {
    await Promise.all(files.slice(i, i + 8).map(async relative => {
      const file = join(root, relative)
      let manifest: WorkspaceManifest
      try {
        manifest = JSON.parse(await readFile(file, 'utf8')) as WorkspaceManifest
      } catch {
        return
      }
      if (manifest.name === undefined) return
      const entries = packages.get(manifest.name) ?? []
      entries.push({ file, manifest })
      packages.set(manifest.name, entries)
    }))
  }
  return packages
}

/**
 * Offer a source checkout link or an exact published package version. Source installations are
 * identified by the real CLI manifest and its unpacked workspace dependencies, including Desktop's
 * development symlink. An incomplete checkout is an error, never a registry fallback.
 * @param installAnchor - Running application's DSH package.json, possibly reached through a symlink.
 * @param version - Running DSH version used by its release family.
 * @returns Resolve an official package name against one listing's workspace snapshot.
 * @throws when a source installation lacks its workspace package, bundle patch, or built runtime.
 */
export function officialBundleTargets(
  installAnchor: string,
  version: string,
  scanWorkspace: typeof workspaceIndex = workspaceIndex,
) {
  let index: ReturnType<typeof workspaceIndex> | undefined
  return (name: string) => resolveTarget(name, installAnchor, version, root => {
    index ??= scanWorkspace(root).catch((error) => {
      index = undefined
      throw error
    })
    return index
  })
}

async function resolveTarget(name: string, installAnchor: string, version: string, lookup: typeof workspaceIndex) {
  const anchor = realpathSync(installAnchor)
  const installation = manifestAt(anchor)
  const source = installation.name === '@deepseek-ai/dsh'
    && Object.values(installation.dependencies ?? {}).some(value => value.startsWith('workspace:'))
  if (!source) return { spec: `${name}@${version}`, version }
  const root = resolve(dirname(anchor), '../..')
  if (anchor !== join(root, 'apps', 'cli', 'package.json')
    || !existsSync(join(root, 'package.json'))
    || manifestAt(join(root, 'package.json')).name !== '@deepseek-ai/dsh-root') {
    throw new Error(`Official bundle ${name}: source DSH installation ${anchor} requires its complete workspace checkout`)
  }
  const matches = (await lookup(root)).get(name) ?? []
  const selected = matches[0]
  if (matches.length !== 1 || selected === undefined) {
    throw new Error(`Official bundle ${name}: expected one workspace package in ${root}, found ${matches.length}; restore the checkout and run pnpm install`)
  }
  const { file, manifest } = selected
  const directory = realpathSync(dirname(file))
  if (manifest.version !== version || manifest.private === true || manifest.dsh?.bundle === undefined) {
    throw new Error(`Official bundle ${name}: ${file} must declare a public bundle at DSH version ${version}`)
  }
  const main = typeof manifest.main === 'string' ? resolve(directory, manifest.main) : undefined
  if (main === undefined || !existsSync(main) || !statSync(main).isFile()) {
    throw new Error(`Official bundle ${name}: built runtime is missing in ${directory}; run pnpm install and pnpm run build in ${root}`)
  }
  for (const patch of bundlePatchPaths(directory, manifest.dsh.bundle)) {
    if (!existsSync(patch) || !statSync(patch).isFile()) {
      throw new Error(`Official bundle ${name}: bundle patch ${patch} is missing; restore the checkout`)
    }
  }
  return { spec: `link:${directory}`, version }
}
