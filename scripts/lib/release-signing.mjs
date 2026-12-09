// Post-signing Windows metadata regeneration helper.
//
// After SignPath signs `Wisle-Setup-<version>.exe`, the installer's byte
// content and size change. Its `.exe.blockmap` and `latest.yml` MUST be
// regenerated from the final signed installer bytes before validation and
// release upload so `electron-updater` differential updates and SHA-512
// verification succeed.

import { lstat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * Regenerate `<setupName>.blockmap` and `latest.yml` from the final signed
 * Windows installer bytes using electron-builder's pure-JS Rabin blockmap
 * builder (`app-builder-lib/out/targets/blockmap/blockmap.js`).
 *
 * @param {{
 *   assetDir: string,
 *   setupName: string,
 *   version: string,
 *   releaseDate?: string,
 * }} options
 * @returns {Promise<{ setupPath: string, blockmapPath: string, metadataPath: string, size: number, sha512: string }>}
 */
export async function regenerateWindowsMetadata({
  assetDir,
  setupName,
  version,
  releaseDate = new Date().toISOString(),
}) {
  if (!assetDir || !setupName || !version) {
    throw new Error('regenerateWindowsMetadata requires assetDir, setupName, and version')
  }
  const setupPath = path.join(assetDir, setupName)
  const info = await lstat(setupPath)
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`signed Windows installer must be a regular file: ${setupPath}`)
  }

  const blockmapPath = path.join(assetDir, `${setupName}.blockmap`)
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap.js')
  const result = await buildBlockMap(setupPath, 'gzip', blockmapPath)
  const size = Number(result?.size ?? info.size)
  const sha512 = String(result?.sha512 || '')
  if (!sha512 || !Number.isSafeInteger(size) || size !== info.size) {
    throw new Error(`blockmap generation returned inconsistent metadata for ${setupName}`)
  }

  const metadataPath = path.join(assetDir, 'latest.yml')
  const yamlLines = [
    `version: ${version}`,
    'files:',
    `  - url: ${setupName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${setupName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
  ]
  await writeFile(metadataPath, `${yamlLines.join('\n')}\n`, 'utf8')
  return { setupPath, blockmapPath, metadataPath, size, sha512 }
}
